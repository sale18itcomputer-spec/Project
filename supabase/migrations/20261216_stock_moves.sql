-- Which purchase each sale took its units from. One sale can draw on several purchases, each with its
-- own cost; a void or an edit must put the units back where they came from.
CREATE TABLE IF NOT EXISTS public.stock_moves (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
  doc_no text NOT NULL, inventory_id uuid NOT NULL REFERENCES public.inventory(id) ON DELETE CASCADE,
  qty numeric NOT NULL, -- negative = left stock, positive = came back
  unit_price numeric NOT NULL DEFAULT 0, by_user text
);
CREATE INDEX IF NOT EXISTS stock_moves_doc_idx ON public.stock_moves (doc_no);
ALTER TABLE public.stock_moves ENABLE ROW LEVEL SECURITY;
-- Same access as the inventory table itself. Rows are only ever added.
DROP POLICY IF EXISTS stock_moves_read ON public.stock_moves;
DROP POLICY IF EXISTS stock_moves_add ON public.stock_moves;
CREATE POLICY stock_moves_read ON public.stock_moves FOR SELECT USING (true);
CREATE POLICY stock_moves_add ON public.stock_moves FOR INSERT WITH CHECK (true);
REVOKE ALL ON public.stock_moves FROM anon, authenticated;
GRANT SELECT, INSERT ON public.stock_moves TO anon, authenticated;
