-- Keeps names, terms, brands and categories in one spelling, whoever saves them: the app, the
-- Telegram bot, an import or JARVIS. Only text labels are touched, never numbers or amounts.

-- Letters and digits only, without accents: "A B C Group Co., Ltd." = "ABC GROUP CO., LTD."
CREATE OR REPLACE FUNCTION public.std_key(v text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT lower(regexp_replace(regexp_replace(normalize(v, NFD), '[̀-ͯ]', '', 'g'), '[\s[:punct:]]+', '', 'g')) $f$;

-- One space between words, none at the ends. Khmer keeps its invisible word breaks.
CREATE OR REPLACE FUNCTION public.std_text(v text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $f$
  SELECT CASE WHEN v ~ '[ក-៿]' THEN btrim(v, E' \t\r\n') ELSE btrim(regexp_replace(v, '[\s ​﻿]+', ' ', 'g')) END $f$;

-- "7", "Net 30", "14 Days", "credit 14 days" -> "Credit 14days"; "c.o.d." -> "COD"
CREATE OR REPLACE FUNCTION public.std_term(v text) RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $f$
DECLARE t text := public.std_text(v); m text[];
BEGIN
  IF t ~* '^(c\.?o\.?d\.?|cash on delivery)$' THEN RETURN 'COD'; END IF;
  m := regexp_match(t, '^(?:net|credit)?\s*(\d{1,3})\s*(?:days?)?(\s+(?:after|from|upon|on)\s+delivery)?$', 'i');
  IF m IS NULL OR m[1]::int = 0 THEN RETURN t; END IF;
  RETURN 'Credit ' || m[1]::int || 'days' || CASE WHEN m[2] IS NULL THEN '' ELSE ' after delivery' END;
END $f$;

-- The official spelling of brands and categories, and other ways people write them.
CREATE TABLE IF NOT EXISTS public.standard_values (kind text NOT NULL, key text NOT NULL, value text NOT NULL, PRIMARY KEY (kind, key));
ALTER TABLE public.standard_values ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.standard_values FROM anon, authenticated;
INSERT INTO public.standard_values SELECT 'brand', public.std_key(b), b FROM unnest(ARRAY['ASUS','MSI','Lenovo','Lenovo Accessories','Dell','HP','Acer','Epson','Ruijie','Vertiv','Antec','Corsair','Intel','AMD','SSTC','Acegeek','Colorful',
  'Kingbank','Kingston','Deepcool','Forev','Adata','FSP','Samsung','ZKTeco','GOC','Addlink','Asrock','GSkill','Priam','Jungle Leopard','Microsoft','Logitech','APC','Trendnet','Other']) b ON CONFLICT DO NOTHING;
INSERT INTO public.standard_values SELECT 'category', public.std_key(c.name), c.name FROM public.categories c WHERE c.name <> '' ON CONFLICT DO NOTHING;
INSERT INTO public.standard_values SELECT 'category', public.std_key(k), v FROM (VALUES
  ('Accessories','Accessories'), ('Accessory','Accessories'), ('Other','Other'), ('General','General'),
  ('Notebook','Laptops & Notebooks'), ('Notebooks','Laptops & Notebooks'), ('Laptop','Laptops & Notebooks'), ('Laptops','Laptops & Notebooks'), ('Gaming Notebook','Laptops & Notebooks'),
  ('Desktop','Desktops & All-In-Ones'), ('Desktops','Desktops & All-In-Ones'), ('AIO','Desktops & All-In-Ones'), ('Desktop and AIO','Desktops & All-In-Ones'),
  ('Monitor','Monitors & Displays'), ('Monitors','Monitors & Displays'), ('Component','Components & Parts'), ('Components','Components & Parts'), ('Printer','Printers & Scanners'), ('Printers','Printers & Scanners')) x(k, v) ON CONFLICT DO NOTHING;

-- A duplicate is never deleted: it points at the record to use, and the app stops listing it.
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS merged_into text;
ALTER TABLE public.contacts ADD COLUMN IF NOT EXISTS merged_into text;

-- The Companies list spelling, when exactly one company in use matches. A merged company gives the
-- name of the record it points at. No match, or two possible matches: keep what was typed.
CREATE OR REPLACE FUNCTION public.std_company(v text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $f$
  WITH hit AS (
    SELECT coalesce(k."Company Name", c."Company Name") n FROM companies c LEFT JOIN companies k ON k."Company ID" = c.merged_into WHERE std_key(c."Company Name") = std_key(v)
    UNION SELECT "Company Name" FROM b2b_companies WHERE std_key("Company Name") = std_key(v))
  SELECT CASE WHEN (SELECT count(*) FROM hit) = 1 THEN (SELECT n FROM hit) ELSE std_text(v) END $f$;

-- Arguments: "rule:Column". On an update only the columns being changed are looked at.
CREATE OR REPLACE FUNCTION public.fn_standardise() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$
DECLARE a text; rule text; col text; was jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END; now_ jsonb := to_jsonb(NEW); patch jsonb := '{}'; v text; s text;
BEGIN
  FOREACH a IN ARRAY TG_ARGV LOOP
    rule := split_part(a, ':', 1); col := substr(a, length(rule) + 2); v := now_ ->> col;
    CONTINUE WHEN v IS NULL OR btrim(v) = '' OR v IS NOT DISTINCT FROM (was ->> col);
    s := CASE rule
      WHEN 'text' THEN std_text(v)
      WHEN 'term' THEN std_term(v)
      WHEN 'company' THEN std_company(v)
      WHEN 'brand' THEN coalesce((SELECT x.value FROM standard_values x WHERE x.kind = 'brand' AND x.key = std_key(v)), std_text(v))
      WHEN 'category' THEN coalesce((SELECT x.value FROM standard_values x WHERE x.kind = 'category' AND x.key = std_key(v)), std_text(v))
      WHEN 'tax' THEN CASE lower(std_text(v)) WHEN 'yes' THEN 'VAT' WHEN 'no' THEN 'NON-VAT' ELSE std_text(v) END
      WHEN 'pipeline' THEN regexp_replace(std_text(v), '^close \(', 'Closure (', 'i')
      WHEN 'staff' THEN coalesce((SELECT min(u."Name") FROM users u WHERE std_key(u."Name") = std_key(v) HAVING count(*) = 1), std_text(v))
    END;
    IF s IS DISTINCT FROM v AND coalesce(s, '') <> '' THEN patch := patch || jsonb_build_object(col, s); END IF;
  END LOOP;
  IF patch <> '{}' THEN NEW := jsonb_populate_record(NEW, patch); END IF;
  RETURN NEW;
END $f$;

-- A second record for the same company or person is refused, with the name of the one to use.
CREATE OR REPLACE FUNCTION public.fn_no_duplicate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $f$
DECLARE same text;
BEGIN
  IF TG_TABLE_NAME = 'contacts' THEN
    SELECT c."Name" || ' (' || c."Customer ID" || ')' INTO same FROM contacts c
    WHERE c.merged_into IS NULL AND c."Customer ID" IS DISTINCT FROM NEW."Customer ID" AND std_key(c."Name") = std_key(NEW."Name") AND std_key(c."Company Name") = std_key(NEW."Company Name") AND std_key(NEW."Name") <> ''
      AND right(regexp_replace(coalesce(c."Tel (1)", ''), '\D', '', 'g'), 8) = right(regexp_replace(coalesce(NEW."Tel (1)", ''), '\D', '', 'g'), 8) LIMIT 1;
  ELSE
    EXECUTE format('SELECT "Company Name" || '' ('' || "Company ID" || '')'' FROM public.%I c WHERE std_key("Company Name") = std_key($1) AND std_key($1) <> '''' AND "Company ID" IS DISTINCT FROM $2 AND to_jsonb(c) ->> ''merged_into'' IS NULL LIMIT 1', TG_TABLE_NAME) INTO same USING NEW."Company Name", NEW."Company ID";
  END IF;
  IF same IS NOT NULL THEN RAISE EXCEPTION 'Already in the list as %. Use that record, or add the branch to the name.', same USING ERRCODE = 'unique_violation'; END IF;
  RETURN NEW;
END $f$;

REVOKE ALL ON FUNCTION public.std_company(text), public.fn_standardise(), public.fn_no_duplicate() FROM public, anon, authenticated;

DO $t$
DECLARE x record;
BEGIN
  FOR x IN SELECT * FROM (VALUES
    ('companies', ARRAY['text:Company Name','term:Payment Term']), ('b2b_companies', ARRAY['text:Company Name','term:Payment Term']),
    ('contacts', ARRAY['text:Name','text:Role','text:Department','company:Company Name']),
    ('contact_logs', ARRAY['text:Contact Name','text:Position','company:Company Name','staff:Responsible By']), ('meeting_logs', ARRAY['text:Participants','company:Company Name']),
    ('pipelines', ARRAY['text:Contact Name','company:Company Name','pipeline:Status','staff:Responsible By','tax:Taxable']), ('b2b_pipelines', ARRAY['text:Contact Name','company:Company Name','pipeline:Status','staff:Responsible By','tax:Taxable']),
    ('quotations', ARRAY['text:Contact Name','text:Stock Status','company:Company Name','term:Payment Term']), ('b2b_quotations', ARRAY['text:Contact Name','text:Stock Status','company:Company Name','term:Payment Term']),
    ('sale_orders', ARRAY['text:Contact Name','company:Company Name','term:Payment Term']), ('b2b_sale_orders', ARRAY['text:Contact Name','company:Company Name','term:Payment Term']),
    ('delivery_orders', ARRAY['text:Contact Name','company:Company Name','term:Payment Term']), ('b2b_delivery_orders', ARRAY['text:Contact Name','company:Company Name','term:Payment Term']),
    ('invoices', ARRAY['text:Contact Name','company:Company Name','term:Payment Term','tax:Taxable','tax:Tax Type']), ('b2b_invoices', ARRAY['text:Contact Name','company:Company Name','term:Payment Term','tax:Taxable','tax:Tax Type']),
    ('receipts', ARRAY['text:Contact Name','company:Company Name','term:Payment Term','tax:Tax Type']), ('b2b_receipts', ARRAY['text:Contact Name','company:Company Name','term:Payment Term','tax:Tax Type']),
    ('inventory', ARRAY['text:model_name','text:vendor_name','brand:brand','category:category']), ('serial_numbers', ARRAY['text:model_name','text:contact_name','company:company_name','brand:brand']),
    ('purchase_orders', ARRAY['text:vendor_name','text:vendor_contact','text:ordered_by_name','term:payment_term']), ('purchase_order_items', ARRAY['text:model_name','text:item_number','brand:brand','category:category']),
    ('consignment_items', ARRAY['brand:brand','category:category']), ('pricelist', ARRAY['text:Model','brand:Brand','category:Category']), ('vendor_pricelist', ARRAY['text:model_name','brand:brand']),
    ('vendors', ARRAY['text:vendor_name','text:contact_person']), ('bill_vendors', ARRAY['text:vendor_name']), ('bills', ARRAY['text:vendor_name']), ('site_survey_logs', ARRAY['staff:Responsible By'])) v(tbl, args)
  LOOP -- "a_" so it runs before the trigger that picks the stock account from the brand
    EXECUTE format('DROP TRIGGER IF EXISTS a_standardise ON public.%I', x.tbl);
    EXECUTE format('CREATE TRIGGER a_standardise BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fn_standardise(%s)', x.tbl, (SELECT string_agg(quote_literal(y), ',') FROM unnest(x.args) y));
  END LOOP;
  FOR x IN SELECT unnest(ARRAY['companies','b2b_companies','contacts']) tbl LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS b_no_duplicate ON public.%I', x.tbl);
    EXECUTE format('CREATE TRIGGER b_no_duplicate BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fn_no_duplicate()', x.tbl);
  END LOOP;
END $t$;
