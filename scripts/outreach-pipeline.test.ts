import test from 'node:test';
import assert from 'node:assert/strict';
import {draftFor,nextStep,parseEvent,recommendations,type Lead} from './outreach-pipeline.js';
const now=new Date('2026-12-20T12:00:00Z');
const lead:Lead={id:'00000000-0000-0000-0000-000000000001',clean_company_name:'Alder Roofing',trade:'roofing contractor',city:'Providence, RI',owner_first_name:'Alex',email:'info@alder-fixture.org',offers_free_estimates:true,outreach_status:'new',inbox_checked_at:null};
const contacted={...lead,outreach_status:'contacted',inbox_checked_at:now};
const sent={step:0 as const,status:'sent',sent_at:new Date('2026-12-13T12:00:00Z')};
test('new leads queue once, terminal or suppressed leads never queue',()=>{
  assert.equal(nextStep(lead,[],now),0);
  assert.equal(nextStep(lead,[{step:0,status:'draft',sent_at:null}],now),null);
  for(const status of ['replied','opted_out','bounced','blocked','demo','customer','closed'])assert.equal(nextStep({...lead,outreach_status:status},[],now),null);
  assert.equal(nextStep(lead,[],now,true),null);
});
test('follow-ups require confirmed send and fresh checked inbox, 3 and 7 days',()=>{
  assert.equal(nextStep(contacted,[sent],now),1);
  assert.equal(nextStep({...contacted,inbox_checked_at:null},[sent],now),null);
  assert.equal(nextStep({...contacted,inbox_checked_at:new Date('2026-12-18T12:00:00Z')},[sent],now),null);
  assert.equal(nextStep(contacted,[{...sent,sent_at:new Date('2026-12-19T12:00:00Z')}],now),null);
  const second={step:1 as const,status:'sent',sent_at:new Date('2026-12-16T12:00:00Z')};
  assert.equal(nextStep(contacted,[sent,second],now),2);
  assert.equal(nextStep(contacted,[sent,second,{step:2,status:'sent',sent_at:now}],now),null);
  assert.equal(nextStep(contacted,[sent,{...second,sent_at:new Date('2026-12-19T12:00:00Z')}],now),null);
});
test('drafts contain no invented proof, with explicit review placeholder and opt-out',()=>{
  const d=draftFor(lead,0);
  assert.match(d.body,/Hi Alex/);assert.match(d.body,/free estimates/);assert.match(d.body,/postal address/);assert.match(d.body,/reply STOP/);
  assert.doesNotMatch(d.body,/guaranteed|recovered \$/i);
  assert.doesNotMatch(draftFor({...lead,offers_free_estimates:null,owner_first_name:null},0).body,/I saw.*free estimates/);
  assert.equal(draftFor(lead,1).variant,d.variant);
});
test('events require provider evidence for confirmed sent and valid lead/timestamp',()=>{
  const e={leadId:lead.id,kind:'sent',step:0,messageId:'fixture-id',threadId:'fixture-thread',occurredAt:'2026-12-19T12:00:00Z'};
  assert.equal(parseEvent(JSON.stringify(e)).kind,'sent');
  assert.throws(()=>parseEvent(JSON.stringify({...e,messageId:''})));
  assert.throws(()=>parseEvent(JSON.stringify({...e,occurredAt:'not a date'})));
});
test('improvement report does not optimize or increase volume on tiny samples',()=>{
  assert.match(recommendations([{variant:'a',sent:3,replies:1}])[0],/20 confirmed/);
  assert.match(recommendations([{variant:'a',sent:20,replies:1},{variant:'b',sent:3,replies:0}])[0],/10 confirmed/);
  assert.match(recommendations([{variant:'a',sent:20,replies:1},{variant:'b',sent:10,replies:3}])[0],/one change at a time/);
});
