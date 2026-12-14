-- Site survey prospects.
--
-- The companies found on a visit used to live only as a dash list inside "Remark", with no way
-- to record who had been followed up. "Prospects" holds them as rows:
--   [{ "name": text, "note": text, "status": "New"|"Contacted"|"Interested"|"Not interested" }]
-- NULL means an older survey that has not been re-saved: the app reads the list out of "Remark".
-- "Remark" is still written (summary + the list), so the weekly report is unchanged.
ALTER TABLE public.site_survey_logs     ADD COLUMN IF NOT EXISTS "Prospects" jsonb;
ALTER TABLE public.b2b_site_survey_logs ADD COLUMN IF NOT EXISTS "Prospects" jsonb;
