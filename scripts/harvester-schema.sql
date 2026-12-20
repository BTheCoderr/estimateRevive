BEGIN;
CREATE TABLE IF NOT EXISTS contractor_leads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    google_place_id TEXT NOT NULL UNIQUE,
    raw_company_name TEXT NOT NULL,
    clean_company_name TEXT NOT NULL,
    trade TEXT NOT NULL,
    city TEXT NOT NULL,
    owner_first_name TEXT,
    email TEXT NOT NULL CHECK (email = btrim(email) AND email <> ''),
    phone TEXT,
    website TEXT NOT NULL CHECK (website <> ''),
    rating NUMERIC NOT NULL CHECK (rating >= 4.5 AND rating <= 5),
    review_count INTEGER NOT NULL CHECK (review_count BETWEEN 20 AND 150),
    outreach_status TEXT NOT NULL DEFAULT 'new',
    last_contacted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS contractor_leads_email_lower_unique
    ON contractor_leads (LOWER(email));
CREATE INDEX IF NOT EXISTS contractor_leads_new_queue_idx
    ON contractor_leads (outreach_status, created_at ASC)
    WHERE outreach_status = 'new';
COMMIT;
