-- Deposit receipts.
--
-- A deposit is recorded on the invoice (invoices."Deposit") and booked by the deposit journal
-- entry, but had no receipt, so it never appeared as money collected. 'deposit' marks the
-- official receipt for that cash: it posts no journal of its own, and Collection does not
-- subtract it a second time. NULL = an ordinary payment receipt.
ALTER TABLE public.receipts     ADD COLUMN IF NOT EXISTS receipt_type text;
ALTER TABLE public.b2b_receipts ADD COLUMN IF NOT EXISTS receipt_type text;
