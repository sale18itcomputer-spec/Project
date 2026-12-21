-- An issued receipt and its journal entry only change together (services/correctReceipt.ts). No screen may
--  * mark it Cancelled while its money is still in the ledger, or bring a cancelled one back,
--  * change its amount or invoice, set it back to Draft, or delete it.
-- For a deliberate repair: SET LOCAL app.allow_receipt_edit = 'on'.
CREATE OR REPLACE FUNCTION public.fn_guard_receipt() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
DECLARE no text := OLD."RV No"; net numeric;
BEGIN
  IF current_setting('app.allow_receipt_edit', true) = 'on' OR OLD."Status" NOT IN ('Issued', 'Cancelled') THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION '% has been issued and cannot be deleted. Cancel it instead.', no; END IF;
  IF OLD."Status" = 'Cancelled' AND NEW."Status" IS DISTINCT FROM OLD."Status" THEN RAISE EXCEPTION '% is cancelled and cannot be used again. Record the payment anew.', no; END IF;
  IF round(NEW."Amount", 2) IS DISTINCT FROM round(OLD."Amount", 2) OR NEW."Inv No" IS DISTINCT FROM OLD."Inv No" OR NEW."Status" = 'Draft' THEN
    RAISE EXCEPTION 'The amount and invoice of % are fixed. Cancel the receipt and record the payment again.', no;
  END IF;
  IF OLD."Status" = 'Issued' AND NEW."Status" = 'Cancelled' THEN
    IF OLD.receipt_type = 'deposit' THEN RAISE EXCEPTION '% is a deposit and belongs to invoice %. It cannot be cancelled by itself.', no, OLD."Inv No"; END IF;
    SELECT coalesce(sum(abs(v)), 0) INTO net FROM (
      SELECT sum(l.debit - l.credit) v FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journal_entry_id
      WHERE j.reference IN (no, no || '-CANCEL') AND j.is_posted GROUP BY l.account_number) x;
    IF net > 0.01 THEN RAISE EXCEPTION '% is still in the ledger. Use Cancel receipt, not the status.', no; END IF;
  END IF;
  RETURN NEW;
END $f$;

DROP TRIGGER IF EXISTS b_guard_receipt ON public.receipts;
DROP TRIGGER IF EXISTS b_guard_receipt ON public.b2b_receipts;
CREATE TRIGGER b_guard_receipt BEFORE UPDATE OR DELETE ON public.receipts FOR EACH ROW EXECUTE FUNCTION public.fn_guard_receipt();
CREATE TRIGGER b_guard_receipt BEFORE UPDATE OR DELETE ON public.b2b_receipts FOR EACH ROW EXECUTE FUNCTION public.fn_guard_receipt();
