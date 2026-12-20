import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { CITIES, TRADES, parseWebsite, safeEmail, scrapeSite } from './harvest-contractors.js';

type City = typeof CITIES[number];
type Trade = typeof TRADES[number];
type Source = 'openstreetmap' | 'registry_seed' | 'overture';
export type Lead = { source: Source; ref: string; sourceUrl: string; name: string; city: City; trade: Trade; website: string; confidence?: number };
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
// Approximate search rectangles; exact locality + region below is required.
export const BOUNDS: Record<City,string> = {
  'Providence, RI':'-71.50,41.75,-71.35,41.90',
  'Warwick, RI':'-71.56,41.63,-71.32,41.80',
  'Cranston, RI':'-71.60,41.70,-71.35,41.83',
  'Putnam, CT':'-72.06,41.84,-71.75,42.03',
  'Worcester, MA':'-71.93,42.19,-71.70,42.37',
};
const OVERTURE_SOURCE='https://docs.overturemaps.org/guides/places/';
const CATEGORY:Record<Trade,RegExp>={
  'roofing contractor': /^(?:roofing|roofer|roofing_contractor|roofing_service|roofing_company|roofing_services)$/,
  'tree service': /^(?:tree_service|tree_services|tree_removal|tree_care|arborist|tree_surgeon)$/,
  'home remodeling contractor': /^(?:home_remodeling|home_improvement|remodeling_contractor|home_renovation|general_contractor|construction_company)$/,
  'fencing contractor': /^(?:fence_contractor|fencing_contractor|fence_and_gate|fence_installation|fencing_service|fencing_company)$/,
};
export function parseOverture(payload: unknown, city: City): Lead[] {
  if (!record(payload)||payload.type!=='FeatureCollection'||!Array.isArray(payload.features)) throw new SourceFailure('INVALID_GEOJSON');
  const leads: Lead[]=[];
  const [locality,region]=city.split(', ');
  for(const feature of payload.features){
    if(!record(feature)||!record(feature.properties))continue;
    const p=feature.properties;
    const id=field(feature.id)||field(p.id);
    const name=record(p.names)?field(p.names.primary):'';
    const countryMatch=Array.isArray(p.addresses)&&p.addresses.some((a:unknown)=>record(a)&&field(a.country).toUpperCase()==='US'&&field(a.locality).toLowerCase()===locality.toLowerCase()&&[region,'US-'+region].includes(field(a.region).toUpperCase()));
    if(!/^[a-zA-Z0-9_-]{4,128}$/.test(id)||!name||name.length>250||!countryMatch||p.operating_status!=='open')continue;
    if(typeof p.confidence!=='number'||!Number.isFinite(p.confidence)||p.confidence<0.6||p.confidence>1)continue;
    const taxonomy=record(p.taxonomy)?p.taxonomy:{};
    const categories=[field(p.basic_category),field(taxonomy.primary),...(Array.isArray(taxonomy.alternates)?taxonomy.alternates.map(field):[])];
    // Exact service categories or a trade-specific company name. Site evidence is still mandatory.
    const categoryTrade=TRADES.find(t=>categories.some(c=>CATEGORY[t].test(c)));
    const trade=TRADES.find(t=>PATTERNS[t].test(name))??categoryTrade;
    const website=Array.isArray(p.websites)?p.websites.map(field).filter(Boolean).map(normalizeSite).find((x):x is string=>x!==null):undefined;
    if(!trade||!website)continue;
    leads.push({source:'overture',ref:id,sourceUrl:OVERTURE_SOURCE,name,city,trade,website,confidence:p.confidence});
  }
  return leads;
}
class SourceFailure extends Error {
  constructor(readonly code:string){super(code);}
}
const runFile=promisify(execFile);
export async function downloadOverture(city:City):Promise<Lead[]>{
  const dir=await mkdtemp(join(tmpdir(),'estimate-overture-'));
  const path=join(dir,'places.geojson');
  try{
    try{
      await runFile('overturemaps',['download','--bbox='+BOUNDS[city],'-f','geojson','--type=place','-o',path],{timeout:120_000,maxBuffer:1_000_000});
    }catch(error:unknown){
      const e=record(error)?error:{};
      throw new SourceFailure(e.code==='ENOENT'?'CLI_MISSING':e.killed?'DOWNLOAD_TIMEOUT':e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'?'CLI_OUTPUT_LIMIT':'DOWNLOAD_FAILED');
    }
    if((await stat(path)).size>64_000_000)throw new SourceFailure('DOWNLOAD_TOO_LARGE');
    let parsed:unknown;
    try{parsed=JSON.parse(await readFile(path,'utf8'));}catch{throw new SourceFailure('INVALID_GEOJSON');}
    return parseOverture(parsed,city);
  }finally{await rm(dir,{recursive:true,force:true});}
}
export function errorCode(error:unknown):string{
  if(error instanceof SourceFailure)return error.code;
  if(error instanceof Error && ['TimeoutError','AbortError'].includes(error.name))return 'TIMEOUT';
  if(record(error)&&typeof error.code==='string'&&/^[A-Z0-9_]{2,30}$/.test(error.code))return error.code;
  return 'UNKNOWN';
}
export function leadScore(lead:Lead,contact:Contact):number{
  return 30+(contact.freeEstimate?30:0)+(contact.owner?20:0)+(lead.source==='registry_seed'?20:0);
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
  seedOnly?: boolean;
}
const key=(l:Lead)=>l.source+':'+l.ref;
export async function runPublic(d: PublicDependencies, limit=50, maxScrapes=100, rotation=new Date().toISOString().slice(0,10)){
  if(!Number.isInteger(limit)||limit<1||limit>50||!Number.isInteger(maxScrapes)||maxScrapes<1||maxScrapes>100) throw new SourceFailure('INVALID_RUN_CAPS');
  const stats={searches:0,failedSearches:0,discovered:0,existing:0,scraped:0,noContact:0,inserted:0,conflicts:0,scrapeErrors:0};
  const found=new Map<string,Lead>();
  if(!d.seedOnly)for (const city of CITIES) {
    stats.searches++;
    try { const batch=await d.search(city);for(const lead of batch)found.set(key(lead),lead);d.log(JSON.stringify({phase:'discovery',city,candidates:batch.length})); }
    catch(error) {stats.failedSearches++;d.log(JSON.stringify({phase:'discovery',city,error:errorCode(error)}));}
    finally {await d.wait(1500);}
  }
  for(const lead of d.seeds)found.set(key(lead),lead);
  if(stats.failedSearches>0&&found.size===0)throw new SourceFailure('SOURCE_UNAVAILABLE_NO_CANDIDATES');
  if(d.seedOnly&&found.size===0)throw new SourceFailure('NO_REGISTRY_SEEDS');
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
  if(process.env.PUBLIC_HARVEST_ENABLED!=='true') throw new SourceFailure('HARVEST_DISABLED');
  const raw=process.env.DATABASE_URL;
  if(!raw)throw new SourceFailure('DATABASE_URL_MISSING');
  const uri=new URL(raw);
  if(!['postgresql:','postgres:'].includes(uri.protocol)||[...uri.searchParams.keys()].some(k=>k.toLowerCase().startsWith('ssl')))throw new SourceFailure('DATABASE_TLS_SETTINGS');
  const seeds=parseSeeds(process.env.CONTRACTOR_SEEDS_JSON);
  const db=new Pool({connectionString:uri.href,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:10000,statement_timeout:15000,max:2});
  const limit=Number(process.env.PUBLIC_HARVEST_LIMIT??'50'), scrapeCap=Number(process.env.PUBLIC_HARVEST_SCRAPE_CAP??'100');
  try {
    console.log(JSON.stringify({phase:'database_preflight'}));
    await db.query('SELECT lead_source, source_ref, source_url, offers_free_estimates, lead_score, source_confidence FROM public.contractor_leads LIMIT 0');
    await runPublic({
      search:downloadOverture,seeds,seedOnly:process.env.PUBLIC_HARVEST_SOURCE==='registry_only',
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
          (lead_source,source_ref,source_url,raw_company_name,clean_company_name,trade,city,owner_first_name,email,website,offers_free_estimates,lead_score,source_confidence)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING id`,
          [l.source,l.ref,l.sourceUrl,l.name,c.cleanName,l.trade,l.city,c.owner,c.email,l.website,c.freeEstimate,leadScore(l,c),l.confidence ?? null]);
        return r.rowCount===1;
      },wait:delay,log:console.log
    },limit,scrapeCap);
  }finally{await db.end();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const discoveryOnly=process.argv.includes('--discover-only');
  const run=discoveryOnly?(async()=>{
    let total=0,failures=0;
    for(const city of CITIES){try{const leads=await downloadOverture(city);total+=leads.length;console.log(JSON.stringify({city,candidates:leads.length}));}catch(error){failures++;console.error(JSON.stringify({city,error:errorCode(error)}));}}
    console.log(JSON.stringify({phase:'coverage',candidates:total,failedCities:failures}));
    if(!total||failures===CITIES.length)throw new SourceFailure('NO_DISCOVERY_CANDIDATES');
  })():main();
  run.catch((error:unknown)=>{console.error(JSON.stringify({phase:'harvester',error:errorCode(error)}));process.exitCode=1;});
}
