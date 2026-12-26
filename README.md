# EstimateRevive — Routine 1: contractor lead harvester

Backend-only standalone project. No UI, authentication, billing, outbound email, live credentials, or deployment.

## Routine 1 V3 — Overture discovery (recommended for presales)

V3 replaces recurring Overpass calls with the official pinned `overturemaps==2.1.2` Python CLI; Node 22 and TypeScript still orchestrate the pipeline. Download five bounded regional rectangles via Overture's public GeoParquet catalog, then require exact U.S. locality/state, open status, confidence ≥0.60, target trade, and a valid business website. The dataset and exact category coverage are variable; no Google reviews or fabricated ratings. No keys or paid search APIs required by V3. See [Overture Places](https://docs.overturemaps.org/guides/places/) and [attribution and source licenses](https://docs.overturemaps.org/attribution/). Preserve the source ID and license attribution. No reselling or redistribution without reviewing applicable terms.

All discovered candidate websites still have to pass the existing trade, company identity, and public same-domain role-inbox checks. Confidence is a dataset quality indicator, not a customer rating. A simple 100-point heuristic is: public role inbox 30, explicit free-estimate text 30, explicit owner label 20, operator-verified registry source 20. This is not a probability or measured purchasing intent. Old rows retain unknown scores until reviewed. No automatic email sending.

Each city reports success counts or a safe error code; other successful cities and verified seeds can proceed even if one fails. If no candidates are available and any discovery failed, abort rather than report a misleading success. Set `PUBLIC_HARVEST_SOURCE=registry_only` with a valid private seed array to skip external map downloads entirely. State roster lookup is still operator-verified, not an automated license-check service.

**V3 activation:** review and apply V2 then V3 migrations in order (V2 already applied on the existing project). V3 preserves all rows, existing private access and uniqueness; adds source confidence, lead score and the Overture source enum. Keep both live flags false until pilot approval. Install the CLI locally if running discovery:

```bash
python3 -m pip install overturemaps==2.1.2
npx tsx scripts/harvest-public-contractors.ts --discover-only
```

The discovery-only mode prints counts by city and does not read the database, scrape websites or write leads. Actual database harvesting still needs the migration, a valid private database URL, verified TLS and the explicit enable flag. First pilot: limit five inserts, ten candidate websites. Data coverage is not guaranteed.

## Routine 1 V2 — legacy OpenStreetMap adapter (superseded by V3)

V2 is backend-only and independent of Google Places/Gemini. It makes at most five bounded OpenStreetMap Overpass searches (one per target municipality), plus accepts optional private, operator-verified state registry records. It visits contractors' own websites and selects only published, same-domain business-role inboxes. It does not guess addresses, send messages, verify mailbox deliverability or automatically pull state registry rosters. A record with no qualifying site or contact is skipped.

- Source: © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL 1.0. Keep source references and attribution; this is for a small internal prospecting workflow, not redistribution or resale. Review ODbL obligations before sharing any resulting OSM-derived database or outputs. [Overpass public service guidelines](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html): small, paced requests; no aggressive retries; switch to self-hosted or other licensed data if scaling. Availability and coverage are not guaranteed.
- Optional registry inputs: [RI CRLB](https://crb.ri.gov/), [MA Contractor Hub](https://www.mass.gov/info-details/ma-contractor-hub), [CT public-domain HIC dataset](https://data.ct.gov/Business/Home-Improvement-Contractor-Licenses-Includes-Acti/5r9m-qgni). Confirm active registration and business website independently, and verify each registry's relevant reuse terms before importing. The input is an operator assertion, not automatic license verification.
- Target geography/trades unchanged. Rating and review count are **unknown (SQL NULL)**, not simulated or imported from Google. Active registration is only asserted for verified registry inputs; OSM entries must not be advertised as license-verified. Trade and company identity require evidence on the fetched site; only clear owner labels yield a name; free-estimate phrases are a signal, not a guarantee.
- The existing email uniqueness, RLS, outreach queue and data are preserved. Source/ref dedup and domain skip reduce duplicates. Website fetches retain the existing robots, timeout, DNS, and response limits. 50 inserted / 100 website candidates max per run; zero results are possible, especially with sparse OSM tagging.

### Activation checklist (not performed by development)

1. Review and apply `scripts/harvester-v2-migration.sql` using the Supabase SQL editor or a privileged PostgreSQL connection. On a clean Supabase project apply the original schema first. The migration is transactional and preserves old Google records and their strict rating constraints. Keep leads private.
2. Set the GitHub repository variable `PUBLIC_HARVEST_ENABLED` to `true` **only after approving live collection**; leave `GOOGLE_PLACES_LICENSE_CONFIRMED` unset/false. Both workflows explicitly avoid harvesting when both flags are true.
3. For the first manual run use `PUBLIC_HARVEST_LIMIT=5` and `PUBLIC_HARVEST_SCRAPE_CAP=10` in repository variables. Existing DATABASE_URL secret is sufficient. The public workflow uses verified TLS and runs Monday at 11:00 UTC or manually. PRs run offline tests only. No data collection on feature branches.
4. Inspect source URLs and contacts in Supabase before increasing the cap. A successful run is not proof of verified deliverability or a guaranteed number of prospects.
5. Optional: set `CONTRACTOR_SEEDS_JSON` as a private **Actions secret**, never a committed file. Format (fictional placeholder, not a real lead):

```json
[{"name":"Fictional Roofing LLC","registrationId":"GC-placeholder","city":"Providence, RI","trade":"roofing contractor","website":"https://example.org","sourceUrl":"https://crb.ri.gov/","active":true}]
```

The private seed is optional and must contain actual verified business sites and source links to be useful. No public lead list or API keys belong in this repository.

For authorized local use set NODE_EXTRA_CA_CERTS to the official Supabase root CA path, and supply secrets through a private environment:
```bash
node --env-file=.env --import tsx scripts/harvest-public-contractors.ts
```

The remainder of this document describes legacy V1, which stays disabled without the Google authorization gate.

## Important activation gate

Google's [Places policies](https://developers.google.com/maps/documentation/places/web-service/policies) restrict exporting, indexing and storing Google Maps content, with an exception for place IDs. The requested durable storage of place names, ratings, reviews counts, phones and URLs for lead generation requires confirming your authorization with Google (or obtaining appropriate custom licensing). Do not set the confirmation flag simply because you have an API key. If permission is unavailable, use an independently licensed contractor directory or first-party data and revise the source adapter and schema accordingly.

The live script refuses to start unless `GOOGLE_PLACES_LICENSE_CONFIRMED=true`; scheduled workflow runs skip the live harvest unless the same repository variable is explicitly set to true. It still installs dependencies, checks types and runs tests. No live API requests, website fetches, database migration, or queries were performed during development.

## Setup (only when ready and authorized)

Requirements: Node.js 22, PostgreSQL 13+ (gen_random_uuid), network access to the services, an authorized Google Places API (New) project and Gemini API access. Restrict API keys to required services; set project quotas and budget alerts before enabling any live run. Use TLS with certificate verification for the PostgreSQL connection and a least-privilege harvester database role with SELECT and INSERT rights only. Apply the SQL once using a database migration/owner role, after independently reviewing it:

```bash
npm ci
npx tsc --noEmit
npm test
# Only against your intended database with approval:
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/harvester-schema.sql
```

The migration creates the table and indexes idempotently on a fresh database; if a table already exists with incompatible columns/constraints or duplicate emails, reconcile it separately rather than expecting CREATE IF NOT EXISTS to upgrade its schema.

Add GitHub repository **Actions secrets**:
- DATABASE_URL
- GOOGLE_PLACES_API_KEY
- GEMINI_API_KEY

Add **repository variables** (Settings → Secrets and variables → Actions → Variables):
- GOOGLE_PLACES_LICENSE_CONFIRMED: true **only** after confirming permitted use and storage
- GEMINI_MODEL (optional; default gemini-2.5-flash, confirm model availability on your account)

The workflow schedules every Monday at 11:00 UTC (6 AM Eastern standard time; 7 AM Eastern daylight time), plus manual workflow_dispatch. It keeps runs serialized and caps execution time at 120 minutes. GitHub Actions must be enabled and the workflow must exist on the default branch for cron; verify Actions notification preferences for failure alerts.

For a local run after all approvals, copy .env.example to .env, fill in approved values, and use Node's env-file support. Do not commit .env, share its contents, or use shell sourcing of untrusted config.

```bash
node --env-file=.env --import tsx scripts/harvest-contractors.ts
```

## Behavior and safeguards
- 5 cities × 4 trades = 20 first-page searches, each asking for up to 20 places. Exact field mask intentionally omits nextPageToken; not exhaustive, no pagination, at most 400 result slots per run. Rating ≥4.5 and ≤5, 20–150 inclusive reviews, nonempty valid website, and matching target city/state in formatted address. The text search does not guarantee trade classification; first qualifying search wins when a place appears under multiple trades.
- More than 10 failed Places queries (11/20 or more) aborts before scraping and exits nonzero. Exactly 10 failures does not abort. One search request per combination; database faults fail the run.
- One initial database lookup skips existing place IDs before any website scraping; map dedup also avoids collecting the same place twice within a run. Both unique database indexes and parameterized ON CONFLICT DO NOTHING protect against concurrent insert collisions. Email is normalized to lowercase. A unique email prevents duplicate rows, **not duplicate sends by future routines**; a later outreach routine must atomically claim records, implement suppression and avoid sending to opted-out inboxes.
- Static HTML only: submitted homepage plus /contact and /about from domain origin. 8-second deadline per attempt including DNS and robots check, 750ms pacing between pages and redirects/candidates. Robots policy is honored conservatively: if robots.txt can't be fetched or redirects, skip rather than bypass. Only public IPv4 DNS targets with pinned connections, HTTPS validation, standard ports, bounded response size, and validated redirects. No browser automation, JS rendering, CAPTCHA bypass, or attempts to scrape gated content. Some sites will be skipped. Neither website contact completeness nor inbox deliverability is guaranteed.
- Cheerio preserves mailto addresses and visible emails, strips scripts/styles, and caps model input. Gemini structured output returns only ownerFirstName, email, cleanCompanyName. Emails must match a published page candidate, pass format checks and not match obvious blocked provider/agency or automated domains. Owner name is optional, with conservative prompt and observed text check; it and trade attribution need manual review. Model does not verify the person's identity or ownership; do not assume accuracy.
- Logs contain counts and query failures, not customer records, emails, API keys or raw DB errors. When all attempted new candidate extractions error, the script fails. Individual inaccessible pages are skipped rather than treated as a Places failure.
- No automated contact in this routine. Confirm contact source terms, business purpose, vendor policy, applicable privacy/marketing laws, and consent/suppression rules before implementing Routine 2. Only use contacts publicly provided by the contractor for appropriate business purposes. Basic safety controls and offline mocks are not a production security certification.

## Verification
Strict compiler and 14 offline mock/unit tests cover qualification boundaries, requested query headers and exact city/trade matrix, invalid/agency email filtering, HTML extraction, Gemini evidence validation, private-host rejection, >50% failure limit, skip-existing behavior, conflicts, missing emails, DB error propagation, and static schema/cron checks. SQL constraints and external integration still need staging verification; no live data used.
