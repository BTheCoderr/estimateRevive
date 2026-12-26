import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuery, parseOsm, parseSeeds, discover, extractContact, runPublic, parseOverture, leadScore, errorCode, type Lead, type PublicDependencies } from './harvest-public-contractors.js';
import { CITIES } from './harvest-contractors.js';
const lead:Lead={source:'openstreetmap',ref:'node/101',sourceUrl:'https://www.openstreetmap.org/node/101',name:'Alder Roofing LLC',city:'Providence, RI',trade:'roofing contractor',website:'https://alder-fixture.org/'};
const page={text:'Alder Roofing offers roof replacement and free estimates. Owner: Alex Jones',emails:['info@alder-fixture.org','designer@agency.org','alex@alder-fixture.org']};
const element={type:'node',id:101,tags:{name:'Alder Roofing LLC',craft:'roofer',website:'https://alder-fixture.org','addr:city':'Providence','addr:state':'RI'}};
const seed={name:'Alder Roofing LLC',registrationId:'GC-fixture',city:'Providence, RI',trade:'roofing contractor',website:'https://alder-fixture.org',sourceUrl:'https://crb.ri.gov/general-contractor-registration',active:true};
test('public search is geographically limited and uses no Google endpoint',()=>{
  for(const city of CITIES){const q=buildQuery(city);assert.match(q,/area\["ISO3166-2"="US-(RI|CT|MA)"\]/);assert.match(q,/nwr\(area.city\)/);assert.match(q,/out tags 200/);}
});
test('OSM candidate requires supported trade, website and correct city/state; rejects partial responses',()=>{
  assert.deepEqual(parseOsm({elements:[element]},'Providence, RI'),[lead]);
  for(const tags of [{...element.tags,website:''},{...element.tags,website:'https://facebook.com/alder'},{...element.tags,'addr:city':'Warwick'},{...element.tags,'addr:state':'MA'},{...element.tags,disused:'yes'},{...element.tags,name:'Alder Cafe',craft:'bakery'}])assert.equal(parseOsm({elements:[{...element,tags}]},'Providence, RI').length,0);
  assert.throws(()=>parseOsm({elements:[element],remark:'timeout'},'Providence, RI'));
});
test('Overpass transport is mocked and bounded; non-200 is an error',async()=>{
  const fake:typeof fetch=async(input,init)=>{assert.equal(input,'https://overpass-api.de/api/interpreter');assert.equal(init?.method,'POST');assert.equal(init?.redirect,'error');return new Response(JSON.stringify({elements:[element]}));};
  assert.deepEqual(await discover('Providence, RI',fake),[lead]);
  await assert.rejects(discover('Providence, RI',async()=>new Response('',{status:429})));
});
test('registry seed is explicit, active, tied to official state source and valid website',()=>{
  assert.equal(parseSeeds(JSON.stringify([seed]))[0].ref,'RI:GC-fixture');
  for(const patch of [{active:false},{sourceUrl:'https://data.ct.gov/record'},{sourceUrl:'https://fake.mass.gov.example.org/'},{city:'Boston, MA'},{website:'http://127.0.0.1/'}])assert.throws(()=>parseSeeds(JSON.stringify([{...seed,...patch}])));
  assert.deepEqual(parseSeeds(undefined),[]);
});
test('local extraction selects only observed same-domain public role inbox and explicit owner',()=>{
  assert.deepEqual(extractContact(lead,page),{email:'info@alder-fixture.org',cleanName:'Alder Roofing',owner:'Alex',freeEstimate:true});
  assert.equal(extractContact(lead,{...page,emails:['alex@alder-fixture.org','info@other.org']}),null);
  assert.equal(extractContact(lead,{...page,text:'Alder sells baked goods.'}),null);
  assert.equal(extractContact(lead,{...page,text:'Unrelated roofing firm offers roof replacement.'}),null);
  assert.equal(extractContact(lead,{...page,text:'Alder roofing offers roof replacement. Alex works here.'})?.owner,null);
});
const deps=(patch:Partial<PublicDependencies>={}):PublicDependencies=>({search:async city=>city===lead.city?[lead]:[],seeds:[],existing:async()=>new Set(),scrape:async()=>page,insert:async()=>true,wait:async()=>{},log:()=>{},...patch});
test('all five city lookups run and saved leads skip all scraping',async()=>{
  let calls=0;const s=await runPublic(deps({search:async city=>{calls++;return city===lead.city?[lead]:[];},existing:async()=>new Set(['openstreetmap:node/101']),scrape:async()=>{throw Error('must not scrape');}}));
  assert.equal(calls,5);assert.equal(s.scraped,0);assert.equal(s.existing,1);
});
test('partial failures preserve successful candidates; total failure with no seeds stops before database lookup',async()=>{
  const result=await runPublic(deps({search:async city=>{if(CITIES.indexOf(city)<3)throw Error('offline');return [lead];}}));
  assert.equal(result.failedSearches,3);assert.equal(result.inserted,1);
  await assert.rejects(runPublic(deps({search:async()=>{throw Error('offline');},existing:async()=>{throw Error('must not query');}})),/SOURCE_UNAVAILABLE_NO_CANDIDATES/);
});
test('registry-only mode avoids external discovery entirely',async()=>{
  const result=await runPublic(deps({seedOnly:true,seeds:parseSeeds(JSON.stringify([seed])),search:async()=>{throw Error('must not call');}}));
  assert.equal(result.searches,0);assert.equal(result.inserted,1);
  await assert.rejects(runPublic(deps({seedOnly:true,seeds:[]})),/NO_REGISTRY_SEEDS/);
});
test('source seeds and OSM duplicates share a website dedup and seed takes precedence',async()=>{
  const seen:Lead[]=[];const s=await runPublic(deps({seeds:parseSeeds(JSON.stringify([seed])),insert:async(l)=>{seen.push(l);return true;}}));
  assert.equal(seen[0].source,'registry_seed');assert.equal(s.scraped,1);assert.equal(s.inserted,1);
});
test('write limits and scrape caps are enforced; DB faults propagate',async()=>{
  const another={...lead,ref:'node/102',name:'Briar Roofing LLC',website:'https://briar-fixture.org/'};
  const d=deps({search:async city=>city===lead.city?[lead,another]:[],scrape:async website=>website.includes('briar')?{text:'Briar Roofing does roof replacements',emails:['info@briar-fixture.org']}:page});
  assert.equal((await runPublic(d,1,100)).inserted,1);
  assert.equal((await runPublic(d,50,1)).scraped,1);
  await assert.rejects(runPublic(d,51,100));
  await assert.rejects(runPublic(deps({insert:async()=>{throw Error('DB fault');}})),/DB fault/);
});
test('no emails returns no lead, conflict is counted without retry',async()=>{
  assert.equal((await runPublic(deps({scrape:async()=>({...page,emails:[]})}))).inserted,0);
  const s=await runPublic(deps({insert:async()=>false}));assert.equal(s.conflicts,1);assert.equal(s.inserted,0);
});

const overtureFeature={type:'Feature',id:'fixture-uuid-101',properties:{names:{primary:'Alder Roofing LLC'},taxonomy:{primary:'roofing_contractor'},basic_category:'roofing',addresses:[{locality:'Providence',region:'US-RI',country:'US'}],websites:['https://alder-fixture.org'],operating_status:'open',confidence:0.85}};
test('Overture requires exact city/state, open status, confidence, trade and website',()=>{
  const data=(p:object)=>({type:'FeatureCollection',features:[{...overtureFeature,properties:{...overtureFeature.properties,...p}}]});
  const [row]=parseOverture(data({}),'Providence, RI');
  assert.equal(row.source,'overture');assert.equal(row.confidence,0.85);assert.equal(row.trade,'roofing contractor');
  for(const patch of [{operating_status:'permanently_closed'},{confidence:0.59},{confidence:null},{websites:['https://facebook.com/alder']},{addresses:[{country:'US',region:'US-MA',locality:'Providence'}]},{addresses:[{country:'US',region:'US-RI',locality:'Warwick'}]},{names:{primary:'Alder Cafe'},taxonomy:{primary:'cafe'},basic_category:'restaurant'}])assert.equal(parseOverture(data(patch),'Providence, RI').length,0);
  assert.throws(()=>parseOverture({},'Providence, RI'),/INVALID_GEOJSON/);
});
test('lead score uses only contact evidence and registry source; diagnostic codes omit raw secrets',()=>{
  const contact=extractContact(lead,page)!;
  assert.equal(leadScore(lead,contact),80);
  assert.equal(leadScore({...lead,source:'registry_seed'},contact),100);
  assert.equal(leadScore(lead,{...contact,owner:null,freeEstimate:false}),30);
  assert.equal(errorCode(new Error('postgresql://secret')), 'UNKNOWN');
  assert.equal(errorCode(Object.assign(new Error('private'),{code:'ETIMEDOUT'})), 'ETIMEDOUT');
});
