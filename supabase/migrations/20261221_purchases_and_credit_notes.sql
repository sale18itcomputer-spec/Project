-- Purchase orders and bills in one save, and credit notes.
-- save_all learns two things: removing the lines of a purchase order or bill, and filling in again
-- an entry that was unposted for correction. A step may also use the id of an entry: {{entry_id}}.
-- Everything else is unchanged from 20261216_save_all.sql.

CREATE OR REPLACE FUNCTION public.save_all(p_key uuid, p_about text, p_steps jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $f$
DECLARE
  allowed constant text[] := ARRAY['invoices','b2b_invoices','receipts','b2b_receipts','inventory','serial_numbers','service_tickets','delivery_orders','b2b_delivery_orders',
    'sale_orders','b2b_sale_orders','purchase_orders','purchase_order_items','bills','bill_lines','journal_entries','stock_moves'];
  before jsonb; step jsonb; tbl text; k text; v jsonb; n int; want int; number text;
  numbers jsonb := '{}'; saved jsonb := '{}'; rec jsonb; cols text; cond text; owed numeric; entry journal_entries;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('save ' || p_key, 0));
  before := save_log_find(p_key);
  IF before IS NOT NULL THEN
    IF before ->> 'about' <> p_about THEN
      RAISE EXCEPTION 'This was already saved (%). Reload to see it before changing anything.', (SELECT string_agg(value, ', ') FROM jsonb_each_text(before -> 'numbers') WHERE key NOT LIKE '%\_id');
    END IF;
    RETURN jsonb_build_object('numbers', before -> 'numbers', 'rows', '{}'::jsonb, 'repeated', true);
  END IF;

  FOR step IN SELECT s.value FROM jsonb_array_elements(p_steps) WITH ORDINALITY s ORDER BY s.ordinality LOOP
    -- Numbers given out earlier in this save are written into the later steps.
    FOR k, number IN SELECT * FROM jsonb_each_text(numbers) LOOP step := replace(step::text, '{{' || k || '}}', number)::jsonb; END LOOP;
    tbl := step ->> 'table';
    IF tbl IS NOT NULL AND tbl <> ALL (allowed) THEN RAISE EXCEPTION 'save_all may not write to %', tbl; END IF;

    CASE step ->> 'do'
    WHEN 'number' THEN -- { do, prefix, as }
      number := (step ->> 'prefix') || lpad(next_document_seq(step ->> 'prefix')::text, coalesce((step ->> 'digits')::int, 5), '0');
      numbers := numbers || jsonb_build_object(step ->> 'as', number);

    WHEN 'insert' THEN -- { do, table, row, as? }
      SELECT string_agg(format('%I', key), ', ') INTO cols FROM jsonb_object_keys(step -> 'row') key;
      EXECUTE format('INSERT INTO public.%I AS t (%s) SELECT %s FROM jsonb_populate_record(NULL::public.%I, $1) RETURNING to_jsonb(t)', tbl, cols, cols, tbl) INTO rec USING step -> 'row';
      IF rec IS NULL THEN RAISE EXCEPTION 'Nothing was saved to %', tbl; END IF;
      IF step ? 'as' THEN saved := saved || jsonb_build_object(step ->> 'as', rec); END IF;

    WHEN 'update' THEN -- { do, table, match, set, rows?, message?, as? }  match: { column: value } or { column: [values] }
      SELECT string_agg(format('%I = s.%I', key, key), ', ') INTO cols FROM jsonb_object_keys(step -> 'set') key;
      cond := NULL;
      FOR k, v IN SELECT * FROM jsonb_each(step -> 'match') LOOP
        cond := concat_ws(' AND ', cond, CASE WHEN jsonb_typeof(v) = 'array' THEN format('t.%I::text IN (SELECT jsonb_array_elements_text(%L::jsonb))', k, v) ELSE format('t.%I IS NOT DISTINCT FROM m.%I', k, k) END);
      END LOOP;
      IF cond IS NULL OR cols IS NULL THEN RAISE EXCEPTION 'An update needs a match and a set'; END IF;
      SELECT coalesce(jsonb_object_agg(key, value) FILTER (WHERE jsonb_typeof(value) <> 'array'), '{}') INTO rec FROM jsonb_each(step -> 'match');
      EXECUTE format('WITH u AS (UPDATE public.%I t SET %s FROM jsonb_populate_record(NULL::public.%I, $1) s, jsonb_populate_record(NULL::public.%I, $2) m WHERE %s RETURNING to_jsonb(t) j) SELECT count(*), (SELECT j FROM u LIMIT 1) FROM u', tbl, cols, tbl, tbl, cond)
        INTO n, rec USING step -> 'set', rec;
      -- The row must still be as the app saw it (the same stock quantity, the same status).
      want := CASE WHEN step ? 'rows' THEN (step ->> 'rows')::int ELSE 1 END; -- rows: null = any number
      IF want IS NOT NULL AND n <> want THEN
        RAISE EXCEPTION '%', coalesce(step ->> 'message', format('%s changed while you were working. Nothing was saved. Reload and try again.', tbl));
      END IF;
      IF step ? 'as' THEN saved := saved || jsonb_build_object(step ->> 'as', rec); END IF;

    WHEN 'delete' THEN -- { do, table, match, rows? }  lines of a purchase order or bill only
      IF tbl NOT IN ('purchase_order_items', 'bill_lines') THEN RAISE EXCEPTION 'save_all may not delete from %', tbl; END IF;
      SELECT string_agg(format('t.%I = m.%I', key, key), ' AND ') INTO cond FROM jsonb_object_keys(step -> 'match') key;
      IF cond IS NULL THEN RAISE EXCEPTION 'A delete needs a match'; END IF;
      EXECUTE format('DELETE FROM public.%I t USING jsonb_populate_record(NULL::public.%I, $1) m WHERE %s', tbl, tbl, cond) USING step -> 'match';
      GET DIAGNOSTICS n = ROW_COUNT;
      want := CASE WHEN step ? 'rows' THEN (step ->> 'rows')::int ELSE 1 END;
      IF want IS NOT NULL AND n <> want THEN RAISE EXCEPTION '% changed while you were working. Nothing was saved. Reload and try again.', tbl; END IF;

    WHEN 'entry' THEN -- { do, header, lines, as?, replace? }  balanced journal entry; the number is given here
      -- A bill has two entries under its number: the bill itself and its payment.
      -- replace: an entry that was unposted for correction is filled in again and keeps its number.
      SELECT * INTO entry FROM journal_entries j WHERE step #>> '{header,reference}' <> '' AND j.reference = step #>> '{header,reference}' AND j.source = step #>> '{header,source}'
        AND (j.description LIKE 'Bill Payment —%') = ((step #>> '{header,description}') LIKE 'Bill Payment —%') ORDER BY j.is_posted DESC LIMIT 1 FOR UPDATE;
      IF FOUND AND coalesce((step ->> 'replace')::boolean, false) AND NOT entry.is_posted THEN
        DELETE FROM journal_entry_lines WHERE journal_entry_id = entry.id;
        INSERT INTO journal_entry_lines (journal_entry_id, account_number, description, debit, credit)
          SELECT entry.id, l ->> 'account_number', l ->> 'description', coalesce((l ->> 'debit')::numeric, 0), coalesce((l ->> 'credit')::numeric, 0) FROM jsonb_array_elements(step -> 'lines') l;
        IF (SELECT count(*) < 2 OR abs(sum(debit) - sum(credit)) > 0.001 FROM journal_entry_lines WHERE journal_entry_id = entry.id) THEN RAISE EXCEPTION 'Journal entry is not balanced'; END IF;
        UPDATE journal_entries SET entry_date = (step #>> '{header,entry_date}')::date, description = step #>> '{header,description}', is_posted = coalesce((step #>> '{header,is_posted}')::boolean, false) WHERE id = entry.id;
        numbers := numbers || jsonb_build_object(coalesce(step ->> 'as', 'entry'), entry.entry_number, coalesce(step ->> 'as', 'entry') || '_id', entry.id);
        CONTINUE;
      END IF;
      IF step #>> '{header,reference}' <> '' AND step #>> '{header,source}' IN ('invoice', 'receipt', 'deposit_receipt', 'bill', 'purchase_order', 'delivery_order')
         AND entry.id IS NOT NULL THEN
        RAISE EXCEPTION '% already has a journal entry. Nothing was saved.', step #>> '{header,reference}';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended('journal entry number', 0));
      FOR attempt IN 1..5 LOOP -- screens not converted yet pick their own number, so one may be taken in between
        SELECT 'JE-' || lpad((coalesce(max(substr(j.entry_number, 4)::int), 0) + attempt)::text, 4, '0') INTO number FROM journal_entries j WHERE j.entry_number ~ '^JE-\d+$';
        BEGIN
          SELECT * INTO entry FROM create_journal_entry_atomic((step -> 'header') || jsonb_build_object('entry_number', number), step -> 'lines');
          EXIT;
        EXCEPTION WHEN unique_violation THEN IF attempt = 5 THEN RAISE; END IF;
        END;
      END LOOP;
      numbers := numbers || jsonb_build_object(coalesce(step ->> 'as', 'entry'), number, coalesce(step ->> 'as', 'entry') || '_id', entry.id);

    WHEN 'not_overpaid' THEN -- { do, table: invoices table, inv_no }  after the receipt is in
      IF tbl NOT IN ('invoices', 'b2b_invoices') THEN RAISE EXCEPTION 'not_overpaid needs an invoice table'; END IF;
      EXECUTE format('SELECT i."Amount" - coalesce(i."Deposit", 0) FROM public.%I i WHERE i."Inv No" = $1 AND i."Status" <> ''Cancel'' FOR UPDATE', tbl) INTO owed USING step ->> 'inv_no';
      IF owed IS NULL THEN RAISE EXCEPTION '% is not an invoice that can be paid. Nothing was saved.', step ->> 'inv_no'; END IF;
      EXECUTE format('SELECT $2 - coalesce(sum(r."Amount"), 0) FROM public.%I r WHERE r."Inv No" = $1 AND r."Status" <> ''Cancelled'' AND r.receipt_type IS DISTINCT FROM ''deposit''', replace(tbl, 'invoices', 'receipts')) INTO owed USING step ->> 'inv_no', owed;
      IF owed < -0.01 THEN RAISE EXCEPTION '% would be overpaid by %. Someone may have recorded this payment already. Nothing was saved.', step ->> 'inv_no', to_char(-owed, 'FM999,999,990.00'); END IF;

    WHEN 'credit_left' THEN -- { do, table: receipts table, memo, total }  a credit memo cannot be spent twice
      PERFORM pg_advisory_xact_lock(hashtextextended('credit memo ' || (step ->> 'memo'), 0));
      EXECUTE format('SELECT ($2)::numeric - coalesce(sum(r."Amount"), 0) FROM public.%I r WHERE r.credit_memo_no = $1 AND r."Status" <> ''Cancelled''', tbl) INTO owed USING step ->> 'memo', step ->> 'total';
      IF owed < -0.01 THEN RAISE EXCEPTION 'Credit memo % has been used by someone else in the meantime. Nothing was saved.', step ->> 'memo'; END IF;

    ELSE RAISE EXCEPTION 'save_all: unknown step %', step ->> 'do';
    END CASE;
  END LOOP;

  PERFORM save_log_add(p_key, p_about, numbers);
  RETURN jsonb_build_object('numbers', numbers, 'rows', saved, 'repeated', false);
END $f$;

-- Purchase order and bill numbers come from the same counter as every other number.
INSERT INTO public.document_sequences (prefix, last_seq, updated_at)
SELECT left(po_number, 8), max(substr(po_number, 9)::int), now() FROM public.purchase_orders WHERE po_number ~ '^PO-\d{4}-\d+$' GROUP BY 1
UNION ALL
SELECT 'BILL-', max(substr(bill_number, 6)::int), now() FROM public.bills WHERE bill_number ~ '^BILL-\d+$' HAVING count(*) > 0
ON CONFLICT (prefix) DO UPDATE SET last_seq = greatest(public.document_sequences.last_seq, excluded.last_seq);
