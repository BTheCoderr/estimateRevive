-- Additive upgrade of the existing private backend table. Review before running.
BEGIN;
ALTER TABLE public.contractor_leads
    ADD COLUMN IF NOT EXISTS lead_source TEXT NOT NULL DEFAULT 'google_places',
    ADD COLUMN IF NOT EXISTS source_ref TEXT,
    ADD COLUMN IF NOT EXISTS source_url TEXT,
    ADD COLUMN IF NOT EXISTS offers_free_estimates BOOLEAN;
UPDATE public.contractor_leads SET source_ref = google_place_id WHERE source_ref IS NULL AND google_place_id IS NOT NULL;
ALTER TABLE public.contractor_leads
    ALTER COLUMN google_place_id DROP NOT NULL,
    ALTER COLUMN rating DROP NOT NULL,
    ALTER COLUMN review_count DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS contractor_leads_source_ref_unique
    ON public.contractor_leads (lead_source, source_ref);
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.contractor_leads'::regclass AND conname = 'contractor_leads_source_valid') THEN
        ALTER TABLE public.contractor_leads ADD CONSTRAINT contractor_leads_source_valid CHECK (
            (lead_source = 'google_places' AND google_place_id IS NOT NULL AND rating IS NOT NULL AND review_count IS NOT NULL)
            OR
            (lead_source IN ('openstreetmap', 'registry_seed') AND source_ref IS NOT NULL AND source_url IS NOT NULL
             AND google_place_id IS NULL AND rating IS NULL AND review_count IS NULL)
        );
    END IF;
END $$;
-- Preserve global lowercase email uniqueness and the existing outreach status queue.
ALTER TABLE public.contractor_leads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.contractor_leads FROM anon, authenticated;
COMMIT;
