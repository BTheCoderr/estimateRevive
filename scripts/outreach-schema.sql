BEGIN;
ALTER TABLE public.contractor_leads ADD COLUMN IF NOT EXISTS inbox_checked_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS public.outreach_messages (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 lead_id UUID NOT NULL REFERENCES public.contractor_leads(id) ON DELETE RESTRICT,
 step SMALLINT NOT NULL CHECK (step BETWEEN 0 AND 2),
 variant TEXT NOT NULL,
 subject TEXT NOT NULL,
 body TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','cancelled')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 sent_at TIMESTAMPTZ,
 provider_message_id TEXT UNIQUE,
 provider_thread_id TEXT,
 UNIQUE (lead_id,step),
 CHECK (status <> 'sent' OR (sent_at IS NOT NULL AND provider_message_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS outreach_messages_queue ON public.outreach_messages (created_at) WHERE status='draft';
CREATE TABLE IF NOT EXISTS public.outreach_suppression (
 email TEXT PRIMARY KEY CHECK (email=lower(btrim(email)) AND email<>''),
 reason TEXT NOT NULL CHECK (reason IN ('opted_out','bounced','blocked')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.outreach_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_suppression ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.outreach_messages,public.outreach_suppression FROM anon,authenticated;
COMMIT;
