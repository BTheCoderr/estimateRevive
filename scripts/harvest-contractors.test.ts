import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  qualifies, safeEmail, cleanHtml, validateExtraction, parseWebsite, isPublicIPv4,
  runHarvest, searchPlaces, FIELD_MASK, SEARCH_URL, CITIES, TRADES, type Dependencies
} from './harvest-contractors.js';

const base = {id:'p1',displayName:{text:'Fixture Roofing LLC'},formattedAddress:'10 Fictional St, Providence, RI 02903, USA',rating:4.5,userRatingCount:20,websiteUri:'https://fixture-roofing.test-domain.com',nationalPhoneNumber:'555-0100'};
const c = qualifies(base,'Providence, RI','roofing contractor')!;
const page = {text:'Alex is the owner of Fixture Roofing. Contact our office.', emails:['office@fixture-roofing.test-domain.com']};
const model = {ownerFirstName:'Alex',email:page.emails[0],cleanCompanyName:'Fixture Roofing LLC'};

test('qualification boundaries are inclusive, with target city and valid website required',()=>{
  assert.ok(c);
  assert.ok(qualifies({...base,rating:5,userRatingCount:150},'Providence, RI','roofing contractor'));
  for (const patch of [{rating:4.49},{rating:NaN},{rating:5.1},{userRatingCount:19},{userRatingCount:151},{userRatingCount:20.5},{websiteUri:''},{websiteUri:'ftp://foo.org'},{formattedAddress:'10 Road, Warwick, RI 02886, USA'},{id:''}])
    assert.equal(qualifies({...base,...patch},'Providence, RI','roofing contractor'),null);
});
test('email excludes invalid, example, agency and automated addresses',()=>{
  assert.equal(safeEmail(' OFFICE@Fixture-Roofing.com '),'office@fixture-roofing.com');
  for(const e of ['invalid','x@example.com','x@sub.wix.com','x@godaddy.com','noreply@fixture-roofing.com','webmaster@real.org','..x@real.org','x@real','x@a-.com']) assert.equal(safeEmail(e),null);
});
test('HTML parser preserves mailto evidence but strips scripts, styles, examples',()=>{
  const data=cleanHtml('<html><body><script>fake@fixture.org</script><style>bad@fixture.org</style><a href="mailto:Office%40fixture.org?subject=Hi">Email</a><p>Owner Alex &amp; team</p><p>sales@fixture.org</p><a href="mailto:web@example.com">x</a></body></html>');
  assert.deepEqual(data.emails.sort(),['office@fixture.org','sales@fixture.org']);
  assert.match(data.text,/Owner Alex & team/);
  assert.doesNotMatch(data.text,/fake@|bad@/);
});
test('Gemini response cannot invent email or unobserved owner; name suffix removed',()=>{
  assert.deepEqual(validateExtraction(model,c,page),{email:page.emails[0],ownerFirstName:'Alex',cleanCompanyName:'Fixture Roofing'});
  assert.equal(validateExtraction({...model,email:'guessed@fixture.org'},c,page),null);
  assert.equal(validateExtraction({...model,email:null},c,page),null);
  assert.equal(validateExtraction({...model,ownerFirstName:'Madeup'},c,page)?.ownerFirstName,null);
});
test('outbound fetch denies private IPs, credentials, custom ports and local URLs',()=>{
  for (const url of ['http://127.0.0.1','http://[::1]','http://user:pass@public.example.org','https://x.example.org:8443','http://admin.internal','file:///etc/passwd']) assert.throws(()=>parseWebsite(url));
  for (const addr of ['127.0.0.1','10.2.3.4','172.16.1.1','192.168.0.1','169.254.169.254','100.64.0.1','192.0.2.1','198.51.100.4','203.0.113.1','::1','224.1.1.1']) assert.equal(isPublicIPv4(addr),false);
  assert.equal(isPublicIPv4('8.8.8.8'),true);
});
test('Places uses the exact endpoint and field mask; no live request',async()=>{
  const fake: typeof fetch=async (input,init)=>{
    assert.equal(input,SEARCH_URL);
    assert.equal(init?.method,'POST');
    const headers=new Headers(init?.headers);
    assert.equal(headers.get('X-Goog-FieldMask'),FIELD_MASK);
    assert.equal(headers.get('X-Goog-Api-Key'),'mock-key');
    assert.equal(JSON.parse(String(init?.body)).textQuery,'tree service in Putnam, CT');
    return new Response(JSON.stringify({places:[base]}));
  };
  assert.deepEqual(await searchPlaces('mock-key','Putnam, CT','tree service',fake),[base]);
});
test('non-OK and malformed Places responses fail',async()=>{
  for (const response of [new Response('no',{status:429}),new Response(JSON.stringify({places:{}})),new Response(JSON.stringify({error:{code:403}}))]) {
    await assert.rejects(searchPlaces('mock','Providence, RI','roofing contractor',async()=>response));
  }
});
function mocks(overrides: Partial<Dependencies> = {}): Dependencies {
  return {
    search:async()=>[],existing:async()=>new Set(),scrape:async()=>page,
    extract:async()=>model,insert:async()=>true,wait:async()=>{},log:()=>{},...overrides
  };
}
test('all 20 query pairs attempted; 11 failures abort before any scrape or DB access',async()=>{
  let calls=0;
  await assert.rejects(runHarvest(mocks({search:async()=>{calls++;if(calls<=11) throw Error('mock');return [base]},existing:async()=>{assert.fail('DB accessed')},scrape:async()=>{assert.fail('scrape called')}})),/11\/20/);
  assert.equal(calls,CITIES.length*TRADES.length);
});
test('exactly half of query failures does not abort',async()=>{
  let calls=0;
  const stats=await runHarvest(mocks({search:async()=>{if(++calls<=10) throw Error('mock');return []}}));
  assert.equal(stats.failedSearches,10);
});
test('deduplicates in-run places, excludes preexisting place before scrape, honors conflict',async()=>{
  const seen: string[]=[];
  const stats=await runHarvest(mocks({
    search:async(city)=>city==='Providence, RI'?[base,{...base,id:'old'},{...base,id:'p2'},{...base,id:'bad',rating:4.0}]:[],
    existing:async(ids)=>{assert.deepEqual(ids,['p1','old','p2']);return new Set(['old'])},
    scrape:async()=>{seen.push('scrape');return page},
    insert:async(candidate,data)=>{assert.equal(data.email,page.emails[0]);return candidate.id==='p1'}
  }));
  assert.equal(seen.length,2);
  assert.equal(stats.candidates,3);assert.equal(stats.skippedExisting,1);assert.equal(stats.inserted,1);assert.equal(stats.conflicts,1);
});
test('no emails means no Gemini request and no insert',async()=>{
  const stats=await runHarvest(mocks({search:async()=>[base],scrape:async()=>({text:'no contacts',emails:[]}),extract:async()=>assert.fail('extract'),insert:async()=>assert.fail('insert')}));
  assert.equal(stats.skippedNoEmail,1);
});
test('DB failures propagate and are not silently treated as conflicts',async()=>{
  await assert.rejects(runHarvest(mocks({search:async()=>[base],insert:async()=>{throw Error('DB offline')}})),/DB offline/);
});
test('all new candidates failing extraction produces failure',async()=>{
  await assert.rejects(runHarvest(mocks({search:async()=>[base],extract:async()=>{throw Error('model unavailable')}})),/Every new candidate failed extraction/);
});
test('schema has case-insensitive email constraint and queued partial index; workflow sets cron and manual dispatch',()=>{
  const sql=readFileSync(new URL('./harvester-schema.sql',import.meta.url),'utf8');
  const yml=readFileSync(new URL('../.github/workflows/harvest-contractors.yml',import.meta.url),'utf8');
  assert.match(sql,/CREATE UNIQUE INDEX[\s\S]*?LOWER\(email\)/i);
  assert.match(sql,/\(outreach_status, created_at ASC\)\s+WHERE outreach_status = 'new'/);
  assert.match(yml,/cron: '0 11 \* \* 1'/);
  assert.match(yml,/workflow_dispatch:/);
});
