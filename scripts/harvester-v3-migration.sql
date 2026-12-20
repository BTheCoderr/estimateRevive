BEGIN;
ALTER TABLE public.contractor_leads
    ADD COLUMN IF NOT EXISTS lead_score INTEGER CHECK (lead_score BETWEEN 0 AND 100),
    ADD COLUMN IF NOT EXISTS source_confidence NUMERIC CHECK (source_confidence BETWEEN 0 AND 1);
ALTER TABLE public.contractor_leads DROP CONSTRAINT IF EXISTS contractor_leads_source_valid;
ALTER TABLE public.contractor_leads ADD CONSTRAINT contractor_leads_source_valid CHECK (
 (lead_source = 'google_places' AND google_place_id IS NOT NULL AND rating IS NOT NULL AND review_count IS NOT NULL)
 OR
 (lead_source IN ('openstreetmap','registry_seed','overture') AND source_ref IS NOT NULL AND source_url IS NOT NULL
 AND google_place_id IS NULL AND rating IS NULL AND review_count IS NULL
 AND (lead_source <> 'overture' OR source_confidence IS NOT NULL))
);
ALTER TABLE public.contractor_leads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.contractor_leads FROM anon, authenticated;
COMMIT;
