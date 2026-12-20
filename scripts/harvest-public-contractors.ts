import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { CITIES, TRADES, parseWebsite, safeEmail, scrapeSite } from './harvest-contractors.js';

type City = typeof CITIES[number];
type Trade = typeof TRADES[number];
type Source = 'openstreetmap' | 'registry_seed';
export type Lead = { source: Source; ref: string; sourceUrl: string; name: string; city: City; trade: Trade; website: string };
type Page = Awaited<ReturnType<typeof scrapeSite>>;
type Contact = { email: string; cleanName: string; owner: string | null; freeEstimate: boolean };
const OSM = 'https://overpass-api.de/api/interpreter';
const STATES = {RI:'US-RI', CT:'US-CT', MA:'US-MA'} as const;
const TAGS: Record<string, Trade> = {
  roofer:'roofing contractor', arborist:'tree service', tree_surgeon:'tree service', tree_service:'tree service',
  fence_maker:'fencing contractor', fencing:'fencing contractor', 
  home_improvement:'home remodeling contractor', renovation:'home remodeling contractor'
};
const PATTERNS: Record<Trade, RegExp> = {
  'roofing contractor': /\broof(?:ing|ers?| replacement| repairs?| install(?:ation)?)\b/i,
  'tree service': /\b(?:tree (?:services?|removal|trimming|pruning|care)|arborist|stump grinding)\b/i,
  'home remodeling contractor': /\b(?:remodel(?:ing|lers?)?|renovat(?:ion|ions|ing)|home improvement)\b/i,
  'fencing contractor': /\b(?:fenc(?:e|ing) (?:installation|installers?|contractors?|repair|company|services?)|fencing|fences)\b/i,
};
const record = (v: unknown): v is Record<string,unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const field = (v: unknown): string => typeof v === 'string' ? v.trim() : '';
const domain = (host: string) => host.toLowerCase().replace(/^www\./, '');
function normalizeSite(s: string): string | null {
  try {
    const u = parseWebsite(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    if (['facebook.com','instagram.com','linkedin.com','yelp.com','google.com','maps.google.com','linktr.ee'].some(d=>domain(u.hostname)===d || domain(u.hostname).endsWith('.'+d))) return null;
    u.search = ''; return u.href;
  } catch { return null; }
}
function classify(name: string, tag: string): Trade | null {
  if (TAGS[tag]) return TAGS[tag];
  return TRADES.find(t=>PATTERNS[t].test(name)) ?? null;
}
export function buildQuery(city: City): string {
  if (!CITIES.includes(city)) throw new Error('Unknown city');
  const [name,state] = city.split(', ') as [string,keyof typeof STATES];
  return `[out:json][timeout:25][maxsize:16000000];
area["ISO3166-2"="${STATES[state]}"]["boundary"="administrative"]->.state;
rel(area.state)["boundary"="administrative"]["name"="${name}"]["admin_level"~"^(7|8|9)$"];
map_to_area->.city;
(
  nwr(area.city)["name"]["craft"~"^(roofer|arborist|tree_surgeon|tree_service|fence_maker|fencing|home_improvement|renovation)$"];
  nwr(area.city)["name"~"roof|tree|arbor|remodel|renovat|fenc|home improvement",i]["office"];
  nwr(area.city)["name"~"roof|tree|arbor|remodel|renovat|fenc|home improvement",i]["craft"];
);
out tags 200;`;
}
export function parseOsm(payload: unknown, city: City): Lead[] {
  if (!record(payload) || !Array.isArray(payload.elements) || payload.remark) throw new Error('Invalid or incomplete Overpass response');
  const out: Lead[] = [];
  for (const item of payload.elements) {
    if (!record(item) || !record(item.tags) || !['node','way','relation'].includes(String(item.type)) || !Number.isSafeInteger(item.id) || Number(item.id)<=0) continue;
    const tags = item.tags;
    const name = field(tags.name);
    const trade = classify(name,field(tags.craft));
    const raw = field(tags.website) || field(tags['contact:website']);
    const website = raw ? normalizeSite(raw) : null;
    if (!name || name.length>250 || !trade || !website || tags.disused === 'yes' || tags.abandoned === 'yes') continue;
    if (field(tags['addr:city']) && field(tags['addr:city']).toLowerCase() !== city.split(', ')[0].toLowerCase()) continue;
    if (field(tags['addr:state']) && field(tags['addr:state']).toUpperCase() !== city.split(', ')[1]) continue;
    const ref = `${item.type}/${item.id}`;
    out.push({source:'openstreetmap',ref,sourceUrl:'https://www.openstreetmap.org/'+ref,name,trade,city,website});
  }
  return out;
}
export async function discover(city: City, fetcher: typeof fetch = fetch): Promise<Lead[]> {
  const response = await fetcher(OSM, {method:'POST',redirect:'error',headers:{'Content-Type':'application/x-www-form-urlencoded','User-Agent':'EstimateReviveResearch/2.0 (+https://github.com/BTheCoderr/estimateRevive)'},body:new URLSearchParams({data:buildQuery(city)}),signal:AbortSignal.timeout(35_000)});
  if (!response.ok) throw new Error('Overpass request failed');
  const reader=response.body?.getReader();
  if (!reader) throw new Error('Missing Overpass body');
  const chunks: Uint8Array[]=[]; let size=0;
  try { while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>2_000_000)throw new Error('Oversized Overpass response');chunks.push(value);} }
  finally { await reader.cancel().catch(()=>{});reader.releaseLock(); }
  return parseOsm(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,city);
}
const REGISTRY_HOSTS = ['crb.ri.gov','dbr.ri.gov','mass.gov','data.ct.gov','portal.ct.gov','elicense.ct.gov'];
export function parseSeeds(raw: string | undefined): Lead[] {
  if (!raw?.trim()) return [];
  const values: unknown = JSON.parse(raw);
  if (!Array.isArray(values) || values.length>500) throw new Error('Invalid registry seed array');
  return values.map((v:unknown):Lead=>{
    if (!record(v)) throw new Error('Invalid registry record');
    const name=field(v.name), id=field(v.registrationId), city=field(v.city) as City, trade=field(v.trade) as Trade;
    const rawWebsite=field(v.website), website=rawWebsite ? normalizeSite(rawWebsite) : null;
    const sourceUrl=parseWebsite(field(v.sourceUrl));
    const host=domain(sourceUrl.hostname);
    const state=city.split(', ')[1];
    const allowedState=state==='RI'?['crb.ri.gov','dbr.ri.gov']:state==='MA'?['mass.gov']:['data.ct.gov','portal.ct.gov','elicense.ct.gov'];
    if (!name || name.length>250 || !id || id.length>100 || !CITIES.includes(city) || !TRADES.includes(trade) || !website || v.active!==true ||
      sourceUrl.protocol!=='https:' || !REGISTRY_HOSTS.some(d=>host===d||host.endsWith('.'+d)) || !allowedState.some(d=>host===d||host.endsWith('.'+d))) throw new Error('Unqualified registry record');
    return {source:'registry_seed',ref:state+':'+id,name,city,trade,website,sourceUrl:sourceUrl.href};
  });
}
const ROLE = /^(?:info|office|contact|sales|hello|inquiries|estimates?|quotes?|service|admin|team|booking|customerservice)(?:[._-][a-z0-9]+)?$/i;
export function extractContact(lead: Lead, page: Page): Contact | null {
  // Require trade evidence on the business's own site, not only a map name.
  if (!PATTERNS[lead.trade].test(page.text)) return null;
  const cleanName=lead.name.replace(/\s+(?:[|–—]|-\s)\s*.*$/u,'').replace(/(?:[,\s]+(?:l\.?l\.?c\.?|inc\.?|corp\.?|corporation|incorporated))\s*$/i,'').trim();
  const distinctive=cleanName.toLowerCase().match(/[a-z0-9]{3,}/g)?.filter(x=>!['roofing','roof','tree','services','service','contractor','construction','company','home','remodeling','fence','fencing','the','and','renovation','renovations','improvement'].includes(x)) ?? [];
  const normalizedText=page.text.toLowerCase().replace(/[^a-z0-9]+/g,' ');
  if (!distinctive.length || !distinctive.some(x=>normalizedText.split(' ').includes(x))) return null;
  const host=domain(new URL(lead.website).hostname);
  const emails = [...new Set(page.emails.map(safeEmail).filter((e):e is string=>!!e))];
  // Only same-domain role inboxes; no guesses, unrelated agencies or private personal mail.
  const email=emails.filter(e=>{const [local,d]=e.split('@');return domain(d)===host&&ROLE.test(local);}).sort((a,b)=>a.localeCompare(b))[0];
  if (!email) return null;
  const ownerMatch=page.text.match(/\b(?:[Oo]wner|[Ff]ounder)\s*:\s*([A-Z][a-z'’-]{1,35})\s+[A-Z][a-z'’-]{1,35}\b/);
  return {email,cleanName:cleanName||lead.name,owner:ownerMatch?.[1]??null,freeEstimate:/\b(?:free (?:in-home )?(?:estimates?|quotes?)|no[- ]obligation (?:estimates?|quotes?))\b/i.test(page.text)};
}
export interface PublicDependencies {
  search(city: City): Promise<Lead[]>;
  seeds: Lead[];
  existing(leads: Lead[]): Promise<Set<string>>;
  scrape(website: string): Promise<Page>;
  insert(lead: Lead, contact: Contact): Promise<boolean>;
  wait(ms: number): Promise<void>;
  log(s: string): void;
}
const key=(l:Lead)=>l.source+':'+l.ref;
export async function runPublic(d: PublicDependencies, limit=50, maxScrapes=100, rotation=new Date().toISOString().slice(0,10)){
  if(!Number.isInteger(limit)||limit<1||limit>50||!Number.isInteger(maxScrapes)||maxScrapes<1||maxScrapes>100) throw new Error('Invalid run caps');
  const stats={searches:0,failedSearches:0,discovered:0,existing:0,scraped:0,noContact:0,inserted:0,conflicts:0,scrapeErrors:0};
  const found=new Map<string,Lead>();
  for (const city of CITIES) {
    stats.searches++;
    try { for(const lead of await d.search(city))found.set(key(lead),lead); }
    catch {stats.failedSearches++;}
    finally {await d.wait(1500);}
  }
  if(stats.failedSearches>stats.searches/2)throw new Error('Most public source searches failed; no writes attempted');
  for(const lead of d.seeds)found.set(key(lead),lead);
  stats.discovered=found.size;
  const existing=await d.existing([...found.values()]);
  const order=(l:Lead)=>createHash('sha256').update(rotation+':'+key(l)).digest('hex');
  const sorted=[...found.values()].sort((a,b)=>Number(b.source==='registry_seed')-Number(a.source==='registry_seed')||order(a).localeCompare(order(b)));
  const visited=new Set<string>();
  for (const lead of sorted) {
    if(stats.inserted>=limit||stats.scraped>=maxScrapes)break;
    const site=domain(new URL(lead.website).hostname);
    if(existing.has(key(lead))||existing.has('site:'+site)||visited.has(site)){stats.existing++;continue;}
    visited.add(site);stats.scraped++;
    let contact:Contact|null=null;
    try {contact=extractContact(lead,await d.scrape(lead.website));}
    catch {stats.scrapeErrors++;continue;}
    finally {await d.wait(750);}
    if(!contact){stats.noContact++;continue;}
    if(await d.insert(lead,contact))stats.inserted++; else stats.conflicts++;
  }
  d.log(JSON.stringify(stats));
  return stats;
}
async function main(){
  if(process.env.PUBLIC_HARVEST_ENABLED!=='true') throw new Error('Public harvest disabled');
  const raw=process.env.DATABASE_URL;
  if(!raw)throw new Error('Missing database URL');
  const uri=new URL(raw);
  if(!['postgresql:','postgres:'].includes(uri.protocol)||[...uri.searchParams.keys()].some(k=>k.toLowerCase().startsWith('ssl')))throw new Error('Invalid database TLS settings');
  const seeds=parseSeeds(process.env.CONTRACTOR_SEEDS_JSON);
  const db=new Pool({connectionString:uri.href,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:10000,statement_timeout:15000,max:2});
  const limit=Number(process.env.PUBLIC_HARVEST_LIMIT??'50'), scrapeCap=Number(process.env.PUBLIC_HARVEST_SCRAPE_CAP??'100');
  try {
    await db.query('SELECT lead_source, source_ref, source_url, offers_free_estimates FROM public.contractor_leads LIMIT 0');
    await runPublic({
      search:discover,seeds,
      existing:async leads=>{
        const refs=leads.map(key);const hosts=leads.map(l=>domain(new URL(l.website).hostname));
        const result=await db.query<{lead_source:string;source_ref:string|null;website:string}>(`SELECT lead_source,source_ref,website FROM public.contractor_leads
          WHERE (lead_source || ':' || source_ref) = ANY($1::text[])
          OR regexp_replace(lower(split_part(split_part(split_part(split_part(website,'://',2),'/',1),'?',1),'#',1)), '^www\\.', '') = ANY($2::text[])`,[refs,hosts]);
        const found=new Set<string>();
        for(const row of result.rows){if(row.source_ref)found.add(row.lead_source+':'+row.source_ref);try{found.add('site:'+domain(new URL(row.website).hostname));}catch{}}
        return found;
      },
      scrape:scrapeSite,
      insert:async(l,c)=>{
        const r=await db.query(`INSERT INTO public.contractor_leads
          (lead_source,source_ref,source_url,raw_company_name,clean_company_name,trade,city,owner_first_name,email,website,offers_free_estimates)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
          [l.source,l.ref,l.sourceUrl,l.name,c.cleanName,l.trade,l.city,c.owner,c.email,l.website,c.freeEstimate]);
        return r.rowCount===1;
      },wait:delay,log:console.log
    },limit,scrapeCap);
  }finally{await db.end();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(()=>{console.error('Public contractor harvester disabled or failed; inspect configuration, migration, and source availability.');process.exitCode=1;});
}
