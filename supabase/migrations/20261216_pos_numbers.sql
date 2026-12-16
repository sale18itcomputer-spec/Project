-- POS invoice and receipt numbers come from the same counter as every other number. Until now the
-- app looked up the highest one and added 1, so two sales at once could get the same number.
INSERT INTO public.document_sequences (prefix, last_seq, updated_at)
SELECT left(no, 9), max(right(no, 4)::int), now() FROM (SELECT "Inv No" no FROM public.invoices WHERE "Inv No" ~ '^POS-\d{4}-\d{4}$') a GROUP BY 1
UNION ALL
SELECT left(no, 11), max(right(no, 4)::int), now() FROM (SELECT "RV No" no FROM public.receipts WHERE "RV No" ~ '^POSRV-\d{4}-\d{4}$') b GROUP BY 1
ON CONFLICT (prefix) DO UPDATE SET last_seq = greatest(public.document_sequences.last_seq, excluded.last_seq);
