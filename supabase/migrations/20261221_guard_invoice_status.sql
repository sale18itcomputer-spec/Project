-- What a screen may not do to an issued invoice, checked by the database so no screen can forget it:
--  * void it while a payment is recorded (the payment would be left without its sale),
--  * mark it Cancel without cancelling its journal entries (only a real void does that),
--  * bring a cancelled one back, or an issued one back to Draft: its stock and ledger would not follow,
--  * delete it: that leaves its entry behind and a hole in the numbers.
-- For a deliberate repair: SET LOCAL app.allow_invoice_status = 'on'.
CREATE OR REPLACE FUNCTION public.fn_guard_invoice_status() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
DECLARE no text := OLD."Inv No"; paid text; net numeric;
BEGIN
  IF current_setting('app.allow_invoice_status', true) = 'on' THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD."Status" IN ('Processing', 'Completed', 'Cancel') THEN RAISE EXCEPTION '% has been issued and cannot be deleted. Void it instead.', no; END IF;
    RETURN OLD;
  END IF;
  IF NEW."Status" IS NOT DISTINCT FROM OLD."Status" THEN RETURN NEW; END IF;
  IF OLD."Status" = 'Cancel' THEN RAISE EXCEPTION '% is cancelled and cannot be opened again. Duplicate it to make a new invoice.', no; END IF;
  IF OLD."Status" NOT IN ('Processing', 'Completed') THEN RETURN NEW; END IF;
  IF NEW."Status" = 'Draft' THEN RAISE EXCEPTION '% has been issued and cannot go back to Draft.', no; END IF;
  IF NEW."Status" = 'Cancel' THEN
    EXECUTE format('SELECT string_agg(r."RV No", '', '' ORDER BY r."RV No") FROM public.%I r WHERE (r."Inv No" = $1 OR r.credit_memo_no = $1) AND r."Status" NOT IN (''Cancelled'', ''Draft'') AND abs(r."Amount") > 0.005',
      replace(TG_TABLE_NAME, 'invoices', 'receipts')) INTO paid USING no;
    IF paid IS NOT NULL THEN RAISE EXCEPTION '% has been paid (%). It cannot be voided. If the money was given back, cancel the receipt first.', no, paid; END IF;
    SELECT coalesce(sum(abs(v)), 0) INTO net FROM (
      SELECT sum(l.debit - l.credit) v FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
      WHERE j.reference = no AND j.is_posted AND j.source IN ('invoice', 'cogs_backfill', 'invoice-edit-adjustment', 'invoice-void') GROUP BY l.account_number) x;
    IF net > 0.01 THEN RAISE EXCEPTION '% is still in the ledger. Use Void, not the status, to cancel an issued invoice.', no; END IF;
  END IF;
  RETURN NEW;
END $f$;

DROP TRIGGER IF EXISTS b_guard_status ON public.invoices;
DROP TRIGGER IF EXISTS b_guard_status ON public.b2b_invoices;
CREATE TRIGGER b_guard_status BEFORE UPDATE OF "Status" OR DELETE ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.fn_guard_invoice_status();
CREATE TRIGGER b_guard_status BEFORE UPDATE OF "Status" OR DELETE ON public.b2b_invoices FOR EACH ROW EXECUTE FUNCTION public.fn_guard_invoice_status();
