import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { safeEmail } from './harvest-contractors.js';
export type Lead={id:string;clean_company_name:string;trade:string;city:string;owner_first_name:string|null;email:string;offers_free_estimates:boolean|null;outreach_status:string;inbox_checked_at:Date|null};
type Step=0|1|2;
type Message={step:Step;status:string;sent_at:Date|null};
const DAY=86_400_000;
const STOP=new Set(['replied','opted_out','bounced','blocked','demo','customer','closed']);
const trim=(s:string)=>s.replace(/[\r\n\t]+/g,' ').trim().slice(0,120);
export function nextStep(lead:Lead,messages:Message[],now:Date,suppressed=false):Step|null{
  if(suppressed||STOP.has(lead.outreach_status)||!safeEmail(lead.email)||messages.some(m=>m.status==='draft'))return null;
  if(messages.length===0)return lead.outreach_status==='new'?0:null;
  // Never infer delivery or lack of reply. Require explicit sent state and fresh inbox evidence.
  if(lead.outreach_status!=='contacted'||!lead.inbox_checked_at||now.getTime()-lead.inbox_checked_at.getTime()>DAY||lead.inbox_checked_at>now)return null;
  const sent=messages.filter(m=>m.status==='sent'&&m.sent_at).sort((a,b)=>a.step-b.step);
  const first=sent.find(m=>m.step===0);
  if(!first?.sent_at||lead.inbox_checked_at<first.sent_at||first.sent_at>now)return null;
  if(!messages.some(m=>m.step===1)&&now.getTime()-first.sent_at.getTime()>=3*DAY)return 1;
  const second=sent.find(m=>m.step===1);
  if(second?.sent_at&&lead.inbox_checked_at>=second.sent_at&&!messages.some(m=>m.step===2)&&now.getTime()-first.sent_at.getTime()>=7*DAY&&now.getTime()-second.sent_at.getTime()>=4*DAY)return 2;
  return null;
}
export function draftFor(lead:Lead,step:Step):{variant:string;subject:string;body:string}{
  const name=trim(lead.clean_company_name),city=trim(lead.city).split(',')[0];
  const owner=lead.owner_first_name&&/^\p{L}[\p{L}'’-]{0,35}$/u.test(lead.owner_first_name)?lead.owner_first_name:null;
  const greeting=owner?`Hi ${owner},`:`Hi ${name} team,`;
  const variant=createHash('sha256').update(lead.id).digest()[0]%2===0?'question':'pilot';
  const subject=variant==='question'?`Quick question about estimates at ${name}`:`Estimate follow-up for ${name}`;
  const relevance=lead.offers_free_estimates===true?`I saw that ${name} offers free estimates in the ${city} area.`:`I came across ${name}, a ${trim(lead.trade)} in the ${city} area.`;
  const initial=variant==='question'?`${relevance}\n\nWhat happens to estimates that don't turn into booked jobs? I'm building EstimateRevive to help local contractors follow up with open estimates. Would you be open to a 10-minute conversation?`:`${relevance}\n\nI'm looking for a few local contractors to try a simple estimate follow-up workflow. Would you be open to a 10-minute conversation about how you handle unclosed quotes today?`;
  const follow=step===1?'Following up on my note about unclosed estimates. Would it be useful to see how a simple follow-up workflow might work for your business?':"One last check-in on EstimateRevive. If this isn't relevant, no worries — I won't follow up again.";
  // Private copy only: an operator must supply a valid postal address, review permission/provider policy, and approve delivery.
  const body=`${greeting}\n\n${step===0?initial:follow}\n\nBaheem\nEstimateRevive\n\nBusiness inquiry / promotional message. If you'd prefer not to receive any further messages, reply STOP.\n[REVIEW REQUIRED: include valid business postal address before sending.]`;
  return{variant,subject,body};
}
async function queue(db:Pool,limit:number){
  if(!Number.isInteger(limit)||limit<1||limit>5)throw Error('INVALID_DAILY_CAP');
  const c=await db.connect();
  try{
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtext('estimate-revive-outreach-queue'))");
    // Cancel queued drafts whenever the lead is no longer eligible; never cancel or rewrite historical sends.
    const cancelled=await c.query(`UPDATE public.outreach_messages m SET status='cancelled'
      FROM public.contractor_leads l WHERE m.lead_id=l.id AND m.status='draft' AND
      (l.outreach_status IN ('replied','opted_out','bounced','blocked','demo','customer','closed') OR EXISTS(SELECT 1 FROM public.outreach_suppression s WHERE s.email=lower(l.email)))`);
    const {rows:[count]}=await c.query<{n:number}>(`SELECT count(*)::int AS n FROM public.outreach_messages
      WHERE (created_at AT TIME ZONE 'America/New_York')::date=(now() AT TIME ZONE 'America/New_York')::date`);
    const {rows:[pending]}=await c.query<{n:number}>("SELECT count(*)::int AS n FROM public.outreach_messages WHERE status='draft'");
    const allowed=Math.max(0,Math.min(limit-count.n,10-pending.n));
    const {rows}=await c.query<Lead & {messages:Message[]}>(`SELECT l.id,l.clean_company_name,l.trade,l.city,l.owner_first_name,l.email,l.offers_free_estimates,l.outreach_status,l.inbox_checked_at,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('step',m.step,'status',m.status,'sent_at',m.sent_at)) FROM public.outreach_messages m WHERE m.lead_id=l.id),'[]'::jsonb) AS messages
      FROM public.contractor_leads l WHERE l.outreach_status IN ('new','contacted')
      AND NOT EXISTS(SELECT 1 FROM public.outreach_suppression s WHERE s.email=lower(l.email))
      AND NOT EXISTS(SELECT 1 FROM public.outreach_messages m WHERE m.lead_id=l.id AND m.status='draft')
      ORDER BY CASE WHEN l.outreach_status='contacted' THEN 0 ELSE 1 END,l.lead_score DESC NULLS LAST,l.created_at LIMIT 500`);
    let inserted=0;
    for(const row of rows){
      if(inserted>=allowed)break;
      const messages=row.messages.map(m=>({...m,sent_at:m.sent_at?new Date(m.sent_at):null}));
      const step=nextStep(row,messages,new Date());
      if(step===null)continue;
      const d=draftFor(row,step);
      const r=await c.query(`INSERT INTO public.outreach_messages(lead_id,step,variant,subject,body)
        SELECT id,$2,$3,$4,$5 FROM public.contractor_leads l WHERE l.id=$1
        AND l.outreach_status=$6 AND NOT EXISTS(SELECT 1 FROM public.outreach_suppression s WHERE s.email=lower(l.email))
        ON CONFLICT(lead_id,step) DO NOTHING RETURNING id`,[row.id,step,d.variant,d.subject,d.body,row.outreach_status]);
      inserted+=r.rowCount??0;
    }
    await c.query('COMMIT');
    console.log(JSON.stringify({phase:'queue',created:inserted,cancelled:cancelled.rowCount,remainingDailyCapacity:allowed-inserted}));
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
type Event={leadId:string;kind:'sent'|'inbox_checked'|'replied'|'opted_out'|'bounced'|'blocked'|'demo'|'customer';step?:Step;messageId?:string;threadId?:string;occurredAt:string};
export function parseEvent(raw:string):Event{
  const e=JSON.parse(raw) as Event;
  if(!e||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(e.leadId)||!['sent','inbox_checked','replied','opted_out','bounced','blocked','demo','customer'].includes(e.kind)||!Number.isFinite(Date.parse(e.occurredAt))||Date.parse(e.occurredAt)>Date.now()+60000)throw Error('INVALID_EVENT');
  if(e.kind==='sent'&&(![0,1,2].includes(e.step??-1)||typeof e.messageId!=='string'||!e.messageId.trim()||e.messageId.length>250||typeof e.threadId!=='string'||!e.threadId.trim()||e.threadId.length>250))throw Error('MISSING_SENT_EVIDENCE');
  return e;
}
async function event(db:Pool,e:Event){
  const c=await db.connect();
  try{
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtext('estimate-revive-outreach-queue'))");
    const {rows:[lead]}=await c.query<Lead>("SELECT * FROM public.contractor_leads WHERE id=$1 FOR UPDATE",[e.leadId]);
    if(!lead)throw Error('UNKNOWN_LEAD');
    if(e.kind==='sent'){
      const result=await c.query(`UPDATE public.outreach_messages SET status='sent',sent_at=$3,provider_message_id=$4,provider_thread_id=$5 WHERE lead_id=$1 AND step=$2
        AND (status='draft' OR (status='sent' AND provider_message_id=$4)) RETURNING id`,[e.leadId,e.step,e.occurredAt,e.messageId,e.threadId]);
      if(result.rowCount!==1)throw Error('MISSING_DRAFT_OR_CONFLICT');
      if(!STOP.has(lead.outreach_status))await c.query("UPDATE public.contractor_leads SET outreach_status='contacted',last_contacted_at=greatest(last_contacted_at,$2::timestamptz),inbox_checked_at=NULL WHERE id=$1",[e.leadId,e.occurredAt]);
    }else if(e.kind==='inbox_checked'){
      if(lead.outreach_status==='contacted')await c.query("UPDATE public.contractor_leads SET inbox_checked_at=greatest(inbox_checked_at,$2::timestamptz) WHERE id=$1",[e.leadId,e.occurredAt]);
    }else{
      if(['opted_out','bounced','blocked'].includes(e.kind))await c.query("INSERT INTO public.outreach_suppression(email,reason) VALUES(lower($1),$2) ON CONFLICT(email) DO NOTHING",[lead.email,e.kind]);
      // Never weaken a suppression or overwrite a completed sale with a reply.
      if(!['opted_out','bounced','blocked'].includes(lead.outreach_status)&&!(lead.outreach_status==='customer'&&e.kind==='replied'))await c.query("UPDATE public.contractor_leads SET outreach_status=$2 WHERE id=$1",[e.leadId,e.kind]);
      await c.query("UPDATE public.outreach_messages SET status='cancelled' WHERE lead_id=$1 AND status='draft'",[e.leadId]);
    }
    await c.query('COMMIT');console.log(JSON.stringify({phase:'reconcile',kind:e.kind}));
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
type Metric={variant:string;sent:number;replies:number};
export function recommendations(metrics:Metric[]):string[]{
  const total=metrics.reduce((n,m)=>n+m.sent,0);
  if(total<20)return ['Collect at least 20 confirmed deliveries before comparing message variants; review individual replies and bounce reasons.'];
  if(metrics.length<2||metrics.some(m=>m.sent<10))return ['Keep collecting balanced samples; at least 10 confirmed deliveries per variant before a comparison.'];
  return ['Compare reply rates by variant and trade; test one change at a time, with a human-approved draft revision. No automatic volume increases.'];
}
async function report(db:Pool){
  const {rows:stages}=await db.query("SELECT outreach_status,count(*)::int AS count FROM public.contractor_leads GROUP BY outreach_status ORDER BY outreach_status");
  const {rows:metrics}=await db.query<Metric>(`SELECT m.variant,count(*)::int AS sent,count(*) FILTER (WHERE l.outreach_status IN ('replied','demo','customer'))::int AS replies
    FROM public.outreach_messages m JOIN public.contractor_leads l ON l.id=m.lead_id WHERE m.status='sent' AND m.step=0 GROUP BY m.variant ORDER BY m.variant`);
  const {rows:[q]}=await db.query("SELECT count(*) FILTER(WHERE status='draft')::int AS drafts,count(*) FILTER(WHERE status='sent')::int AS sent FROM public.outreach_messages");
  // Counts only in public CI logs. Cumulative status is a proxy, not attributed response causality.
  console.log(JSON.stringify({phase:'report',stages,queue:q,variants:metrics,recommendations:recommendations(metrics)},null,2));
}
async function main(){
  if(process.env.OUTREACH_PIPELINE_ENABLED!=='true')throw Error('PIPELINE_DISABLED');
  const url=new URL(process.env.DATABASE_URL??'');
  if(!['postgresql:','postgres:'].includes(url.protocol)||[...url.searchParams.keys()].some(k=>k.toLowerCase().startsWith('ssl')))throw Error('INVALID_DATABASE_TLS');
  const db=new Pool({connectionString:url.href,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:10000,statement_timeout:15000,max:2});
  try{
    const mode=process.argv[2]??'queue';
    if(mode==='queue')await queue(db,Number(process.env.OUTREACH_DAILY_LIMIT??'5'));
    else if(mode==='report')await report(db);
    else if(mode==='record-event')await event(db,parseEvent(process.env.OUTREACH_EVENT_JSON??''));
    else throw Error('INVALID_MODE');
  }finally{await db.end();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch((e:unknown)=>{const code=e instanceof Error&&/^[A-Z0-9_]{3,40}$/.test(e.message)?e.message:'PIPELINE_FAILED';console.error(code);process.exitCode=1;});
}
