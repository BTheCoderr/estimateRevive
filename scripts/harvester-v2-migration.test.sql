-- Run on disposable PostgreSQL only, never production.
\set ON_ERROR_STOP on
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
\ir harvester-schema.sql
INSERT INTO public.contractor_leads
 (google_place_id,raw_company_name,clean_company_name,trade,city,email,website,rating,review_count)
 VALUES ('fixture-google-id','Fixture','Fixture','roofing contractor','Providence, RI','office@fixture.invalid','https://fixture.invalid',4.5,20);
\ir harvester-v2-migration.sql
\ir harvester-v2-migration.sql
INSERT INTO public.contractor_leads
 (lead_source,source_ref,source_url,raw_company_name,clean_company_name,trade,city,email,website,offers_free_estimates)
 VALUES ('openstreetmap','node/1','https://www.openstreetmap.org/node/1','Fixture Two','Fixture Two','tree service','Warwick, RI','info@fixture2.invalid','https://fixture2.invalid',true);
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.contractor_leads WHERE google_place_id='fixture-google-id' AND lead_source='google_places' AND source_ref='fixture-google-id' AND rating=4.5 AND review_count=20)
 THEN RAISE EXCEPTION 'Old record not preserved'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.contractor_leads WHERE lead_source='openstreetmap' AND google_place_id IS NULL AND rating IS NULL AND review_count IS NULL)
 THEN RAISE EXCEPTION 'Public source missing or fabricated ratings'; END IF;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.contractor_leads'::regclass)
 OR has_table_privilege('anon','public.contractor_leads','SELECT') OR has_table_privilege('authenticated','public.contractor_leads','SELECT')
 THEN RAISE EXCEPTION 'Private access protection missing'; END IF;
 BEGIN
 INSERT INTO public.contractor_leads (lead_source,source_ref,source_url,raw_company_name,clean_company_name,trade,city,email,website)
 VALUES ('registry_seed','RI:123','https://crb.ri.gov/','Third','Third','tree service','Warwick, RI','INFO@FIXTURE2.INVALID','https://fixture3.invalid');
 RAISE EXCEPTION 'Duplicate email allowed';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
 INSERT INTO public.contractor_leads (lead_source,source_ref,source_url,raw_company_name,clean_company_name,trade,city,email,website)
 VALUES ('openstreetmap','node/1','https://www.openstreetmap.org/node/1','Third','Third','tree service','Warwick, RI','info@fixture3.invalid','https://fixture3.invalid');
 RAISE EXCEPTION 'Duplicate source allowed';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
 INSERT INTO public.contractor_leads (google_place_id,raw_company_name,clean_company_name,trade,city,email,website)
 VALUES ('invalid-fixture','Third','Third','tree service','Warwick, RI','info@fixture3.invalid','https://fixture3.invalid');
 RAISE EXCEPTION 'Missing Google ratings allowed';
 EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
\ir harvester-v3-migration.sql
\ir harvester-v3-migration.sql
INSERT INTO public.contractor_leads
 (lead_source,source_ref,source_url,raw_company_name,clean_company_name,trade,city,email,website,lead_score,source_confidence)
 VALUES ('overture','fixture-id','https://docs.overturemaps.org/guides/places/','Fourth','Fourth','roofing contractor','Providence, RI','office@fixture4.invalid','https://fixture4.invalid',60,0.85);
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.contractor_leads WHERE lead_source='overture' AND lead_score=60 AND source_confidence=0.85 AND rating IS NULL AND review_count IS NULL)
 THEN RAISE EXCEPTION 'Overture insertion failed'; END IF;
 IF (SELECT COUNT(*) FROM public.contractor_leads)<>3 THEN RAISE EXCEPTION 'Existing rows were not preserved'; END IF;
 BEGIN
 INSERT INTO public.contractor_leads (lead_source,source_ref,source_url,raw_company_name,clean_company_name,trade,city,email,website,lead_score,source_confidence)
 VALUES ('overture','invalid-id','https://docs.overturemaps.org/','Invalid','Invalid','roofing contractor','Providence, RI','x@fixture5.invalid','https://fixture5.invalid',101,0.9);
 RAISE EXCEPTION 'Invalid score accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
\ir outreach-schema.sql
\ir outreach-schema.sql
INSERT INTO public.outreach_messages(lead_id,step,variant,subject,body)
 SELECT id,0,'question','Fixture draft','Fixture private copy' FROM public.contractor_leads WHERE lead_source='overture';
DO $$ BEGIN
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.outreach_messages'::regclass)
 OR has_table_privilege('anon','public.outreach_messages','SELECT') OR has_table_privilege('authenticated','public.outreach_suppression','SELECT')
 THEN RAISE EXCEPTION 'Outreach tables not private'; END IF;
 BEGIN
 INSERT INTO public.outreach_messages(lead_id,step,variant,subject,body)
 SELECT id,0,'question','Duplicate','Duplicate' FROM public.contractor_leads WHERE lead_source='overture';
 RAISE EXCEPTION 'Duplicate sequence step allowed';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
 UPDATE public.outreach_messages SET status='sent';
 RAISE EXCEPTION 'Sent without provider ID allowed';
 EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
