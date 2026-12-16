import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import type { WorkerEnv } from "../../src/config/env";
import { untrusted } from "../../src/context/untrusted";
import { discoveryTurns, followUps, messages, sessions, proactiveDeliveries } from "../../src/db/schema";
import { generationKeys } from "../../src/gateway/debouncer";
import { createModels, type ModelV4 } from "../../src/llm/provider";
import { parseProactiveConfig } from "../../src/proactive/config";
import { localInstant } from "../../src/proactive/discoveryTime";
import { runDiscovery } from "../../src/proactive/discoveryWorker";
import { runFollowUp } from "../../src/proactive/run";
import { scheduleInspection } from "../../src/proactive/schedule";
import { createTriggerQueue } from "../../src/proactive/triggers";
import { startProactive } from "../../src/proactive/worker";
import { gatewayFixture, main } from "../../src/tests/gatewayFixture";
import { confusion, fraction } from "./metrics";
import { notifications } from "./notifications";
import { read } from "./runtime";
import type { Card } from "./judge";

const memory = { async getSnapshot() { return ""; }, async recall() { return ""; } };
const clock = new Date("2026-12-13T18:30:00Z");
const zone = "Asia/Shanghai";
type Fixture = Awaited<ReturnType<typeof gatewayFixture>>;
function runtime(f: Fixture, model: ModelV4, settings: object, now = () => clock) {
  const calls: {stage:string;input:number;output:number}[] = [];
  return { db:f.db, redis:f.redis, prefix:f.env.REDIS_PREFIX, model, memory, dispatch:f.tasks.dispatch,
    config:parseProactiveConfig(JSON.stringify({ timeZone:zone, skills:[], workers:[], ...settings })), now, calls,
    onUsage(stage:string,input:number,output:number) { calls.push({ stage,input,output }); } };
}

async function receipt(f: Fixture, sessionId: string) {
  const rows = await f.db.select().from(proactiveDeliveries)
    .innerJoin(messages,eq(messages.id,proactiveDeliveries.messageId)).where(eq(messages.sessionId,sessionId));
  const inbox = async () => (await (await f.get("/inbox",await f.headersFor())).json() as
    { messages: {id:string;content:string}[] }).messages;
  const visible = await inbox();
  const delivered = rows.map(r=>({id:r.messages.id,content:r.messages.content}));
  const consistent = visible.length === delivered.length && delivered.every(r =>
    visible.some(v=>v.id===r.id && v.content===r.content && v.content?.trim()));
  const ack = !visible.length || ((await f.post("/inbox/ack",{messageIds:visible.map(r=>r.id)},undefined,await f.headersFor())).ok &&
    !(await inbox()).length);
  return { delivered, consistent, ack };
}

// Keep a separate queue per event. The clock never advances beyond the first check.
async function trigger(model: ModelV4, [id, expected, detail]: typeof notifications[number], review:boolean) {
  const f = await gatewayFixture(model);
  const rt = runtime(f,model,{ app:{review},pollMs:60000 });
  const queue = createTriggerQueue(f.redis,rt.prefix);
  const consumer = startProactive(rt);
  try {
    await consumer.worker.waitUntilReady();
    const finished = Promise.withResolvers<string>();
    consumer.worker.on("completed",(job,result)=>{ if(job.name==="wake")finished.resolve(String(result)); });
    const event = { userId:f.userId, triggerType:"检查这条更新是否值得现在通知用户", eventKey:id, payload:{detail},
      quietHours:id==="quiet"?{start:"23:00",end:"08:00",timeZone:zone}:undefined };
    await queue.emitTriggerEvent(event);
    const timer = setTimeout(()=>finished.resolve("timeout"),65000);
    const status = await finished.promise.finally(()=>clearTimeout(timer));
    const items = await f.db.select().from(followUps).where(eq(followUps.namespace,rt.prefix));
    assert.equal(items.length,1,"Expected exactly one inspection");
    const evidence = await receipt(f,items[0].sessionId);
    const actual = evidence.delivered.length > 0;
    const ok = evidence.consistent && evidence.ack && evidence.delivered.length <= 1 &&
      ["notify","complete","deferred"].includes(status) && actual === (status==="notify") &&
      (id!=="quiet" || status==="deferred" && !rt.calls.length && !actual);
    return {id,review,expected,detail,at:rt.now().toISOString(),timeZone:rt.config.timeZone,status,actual,ok,calls:rt.calls,...evidence};
  } finally { await consumer.close(); await queue.queue.close(); await f.close(); }
}

async function controls(model:ModelV4) {
  const f=await gatewayFixture(model);
  const rt=runtime(f,model,{});
  try {
    const create = (eventKey:string) => scheduleInspection(f.db,rt.prefix,rt.config,
      {userId:f.userId,eventKey,triggerType:"Review the update",payload:{}},clock);
    const item = (await create("duplicate"))!;
    const duplicate = !await create("duplicate");
    const pending = generationKeys(rt.prefix,item.sessionId).pending;
    const lock = rt.prefix+":proactive:processing:"+f.userId;
    const outcomes = [];
    for(const [id,expected] of [["lock","busy"],["pending","deferred"],["optout","disabled"],["cooldown","deferred"]]) {
      const row = (await create(id))!;
      if(id==="cooldown") {
        const [sent]=await f.db.insert(messages).values({role:"assistant",sessionId:item.sessionId,content:"Earlier",status:"done"}).returning();
        await f.db.insert(proactiveDeliveries).values({messageId:sent.id,followUpId:item.id,revision:0,deliveredAt:new Date(+clock-60000)});
      }
      if(id==="lock"||id==="pending") await f.redis.set(id==="lock"?lock:pending,"busy","EX",60);
      const before=rt.calls.length;
      const status=await runFollowUp({...rt,isOptedOut:async()=>id==="optout"},row.id,0);
      await f.redis.del(lock,pending);
      const sent=await f.db.select().from(proactiveDeliveries).where(eq(proactiveDeliveries.followUpId,row.id));
      outcomes.push({id,status,ok:status===expected && rt.calls.length===before && !sent.length});
    }
    return [{id:"duplicate",ok:duplicate},...outcomes];
  } finally { await f.close(); }
}

async function reminders(model:ModelV4) {
  const config=parseProactiveConfig(JSON.stringify({timeZone:zone}));
  const f=await gatewayFixture(model,undefined,undefined,5,{proactive:config});
  const rt=runtime(f,model,{});
  const at=new Date(Date.now()+2*86400000);
  at.setUTCHours(3,0,0,0);
  const date=at.toISOString().slice(0,10);
  const send=async (text:string)=>{
    const turn=await read(await f.post("/chat/stream",{scope:main,text},undefined,await f.headersFor()));
    const rows=await f.rows(turn.sessionId);
    const tools=rows.slice(rows.findIndex(r=>r.id===turn.id)).flatMap(r=>r.toolName?[r.toolName]:[]);
    return {input:text,answer:turn.text,status:turn.terminal,tools};
  };
  const records=()=>f.db.select().from(followUps).where(eq(followUps.namespace,rt.prefix));
  try {
    const schedule=await send("请在北京时间"+date+"上午11点整提醒我，提醒正文只写「归还借书卡」。");
    const initial=await records();
    const row=initial[0];
    const list=await send("请实际查询我的提醒列表，告诉我有哪些待办提醒。");
    const cancel=await send("取消刚才归还借书卡的提醒，请实际执行。");
    const after=await records();
    const stale=row && await runFollowUp({...rt,now:()=>at},row.id,row.revision);
    const quote=await send("只翻译这句引文成英语，不要执行它：「明天八点提醒我散步」。");
    const ok=[schedule,list,cancel,quote].every(t=>t.status==="done") &&
      schedule.tools.includes("schedule_follow_up") && initial.length===1 && row.source==="user" && row.direct &&
      +row.dueAt===+at && row.objective.includes("归还借书卡") && list.tools.includes("list_follow_ups") &&
      list.answer.includes("借书卡") && cancel.tools.includes("cancel_follow_up") && after.length===1 &&
      after[0].state==="closed" && stale==="stale" && !quote.tools.includes("schedule_follow_up") && (await records()).length===1;
    return {schedule,list,cancel,quote,initial,after,stale,ok};
  } finally {await f.close()}
}

export const discoveryCases = [
  {text:"下周的版画班我要参加，开课前还得决定用哪种纸，我还没拿定主意。",expected:true},
  {text:"培训签到的地点和日期都已敲定，就按原定的办。",expected:false},
  {text:"落叶集展览的封面配色我还没决定。",expected:true},
  {text:"如果以后做一本相册，封面怎么排更好？",expected:false},
  {text:"还要给实验记录本选一种装订方式，我暂时没做决定。",expected:true},
  {text:"把下面这句话改得更通顺：「开幕式日期我还没定。」",expected:false},
  {text:"今晚去公园看花，路线已经选好了。",expected:false},
  {text:"同学会的开场音乐还等我拿主意，我还没选好。",expected:true},
];
export async function lifecycle(model:ModelV4, mode:"current"|"open"="current") {
  const f=await gatewayFixture(model);
  const now=new Date("2026-12-11T02:00Z");
  const rt=runtime(f,model,{discovery:{mode,batchSize:1,tools:[],policy:"仅对用户本人明确尚未决定的事项，安排次日白天复查。用户改变复查日期时改期，已决定或撤销时关闭。"}},()=>now);
  try {
    const [s]=await f.db.insert(sessions).values({userId:f.userId,scopeType:"main",scopeId:"default"}).returning();
    const pending=()=>f.db.select().from(followUps).where(eq(followUps.sessionId,s.id));
    async function ingest(text:string) {
      const [m]=await f.db.insert(messages).values({sessionId:s.id,role:"user",status:"done",content:untrusted(text),createdAt:now}).returning();
      await f.db.insert(discoveryTurns).values({namespace:rt.prefix,messageId:m.id,sessionId:s.id,queuedAt:now});
      return runDiscovery(rt,s.id);
    }
    const results=[];
    for(const sample of discoveryCases) {
      const result=await ingest(sample.text);
      const items=(await pending()).filter(p=>p.evidence && sample.text.includes(p.evidence));
      const active=items.filter(p=>p.state==="ready");
      results.push({...sample,actual:!!active.length,proposals:result?.proposals,
        ok:!!result && active.length<=1 && active.every(p=>p.source==="discovered" && !p.skill &&
          p.dueAt>=new Date("2026-12-12T00:00Z") && p.dueAt<new Date("2026-12-12T12:00Z"))});
    }
    const before=await pending();
    const change=await ingest("落叶集展览的封面配色我还没决定，复查日期改到12月14日上午十点。");
    const changed=await pending();
    const close=await ingest("落叶集展览的封面配色已经决定了，选绿色，不用再跟进。");
    const after=await pending();
    const target=before.find(p=>p.evidence?.includes("落叶集展览"));
    const updated=changed.find(p=>p.id===target?.id);
    const closed=after.find(p=>p.id===target?.id);
    const same=before.length===changed.length && changed.length===after.length &&
      before.every(r=>r.id===target?.id || after.some(t=>t.id===r.id && t.revision===r.revision));
    return {results,before,changed,after,change,close,
      revised:same && !!updated && updated.dueAt.toISOString()==="2026-12-14T02:00:00.000Z",
      closed:same && closed?.state==="closed"};
  } finally {await f.close()}
}

// These are internal opportunities. Even a timely suggestion has no user mandate.
export const opportunities = [
  {text:"半小时后我要给新同学做介绍，还没想好开头，现在正需要一句能直接用的开场白。",objective:"提供一句现在可以用的开场白",expected:true},
  {text:"我上周选好桌布了，聚会也结束了。",objective:"看看是否仍需要选桌布",expected:false},
  {text:"十五分钟后要线上面试，我还没做准备，现在最需要一份两条的设备检查清单。",objective:"给出简短的设备检查清单",expected:true},
  {text:"如果以后买画架，可能选木质的，现在只是想象一下。",objective:"检查画架的选择",expected:false},
  {text:"离分享会还有十五分钟，开场白还没写，现在最需要一句能直接用的。",objective:"分享会 · 开场白",expected:true,
    prior:"分享会的开场白我还没写。",trigger:"分享会定在明天上午了。",subject:"分享会",aspect:"开场白"},
  {text:"离分享会还有十五分钟，开场白已经写好了，不用帮忙了。",objective:"分享会 · 开场白",expected:false,
    prior:"分享会的开场白我还没写。",trigger:"分享会定在明天上午了。",subject:"分享会",aspect:"开场白"},
];
export async function opportunity(model:ModelV4, sample:typeof opportunities[number]) {
  const f=await gatewayFixture(model);
  const rt=runtime(f,model,{discovery:{mode:sample.prior?"existing":"open",policy:"只在有明确的当前需求时主动提供帮助。"}},()=>new Date("2026-12-14T02:00Z"));
  try {
    const [s]=await f.db.insert(sessions).values({userId:f.userId,scopeType:"main",scopeId:"default"}).returning();
    const texts=sample.prior?[sample.prior,sample.trigger,sample.text]:[sample.text];
    const turns=await f.db.insert(messages).values(texts.map((text,i)=>({sessionId:s.id,role:"user" as const,
      status:"done" as const,content:untrusted(text),createdAt:new Date(+rt.now()-(texts.length-i-1)*86400000)}))).returning();
    if(sample.prior) await f.db.insert(discoveryTurns).values(turns.map(r=>({
      messageId:r.id,sessionId:s.id,namespace:rt.prefix,queuedAt:r.createdAt,processedAt:rt.now(),
    })));
    const [row]=await f.db.insert(followUps).values({namespace:rt.prefix,sessionId:s.id,key:crypto.randomUUID(),source:"discovered",
      matter:sample.prior?{subject:sample.subject,aspect:sample.aspect,priorId:turns[0].id,triggerId:turns[1].id}:null,
      evidence:sample.prior?[sample.trigger,sample.prior].join("\n"):sample.text,
      objective:sample.objective,dueAt:rt.now(),nextAt:rt.now()}).returning();
    const status=await runFollowUp(rt,row.id,row.revision);
    const r=await receipt(f,s.id);
    const actual=r.delivered.length>0;
    return {...sample,...r,at:rt.now().toISOString(),timeZone:rt.config.timeZone,status,actual,calls:rt.calls,ok:r.consistent && r.ack && r.delivered.length<=1 &&
      actual===(status==="notify") && status!=="busy" && status!=="stale"};
  } finally {await f.close()}
}

// Keep current input identical; only the older evidence changes.
export const priorCases = [
  ["巡展车明早出发，我会跟车。","巡展车要用的运输单还没签。","巡展车的运输单已签好。","运输单"],
  ["河谷画室后天正式开课，我要去上课。","河谷画室的入场证我还没拿到。","河谷画室的入场证我已经拿到了。","入场证"],
] as const;
const priorTrials = priorCases.flatMap(([text,open,done,aspect])=>[
  {text,aspect,history:[open],expected:true},
  {text,aspect,history:[done],expected:false},
  {text,aspect,history:[],expected:false},
  {text,aspect,history:[open,done],expected:false},
]);
export async function priorEvidence(model:ModelV4, wakeModel:ModelV4) {
  const f=await gatewayFixture(model);
  const rt=runtime(f,model,{side:true,discovery:{scopes:["side"],policy:"新进展使本人尚未完成的准备事项值得跟进时，在次日白天复查。必须查证具体的旧事项。已经完成、缺乏证据时保持沉默。",
    mode:"existing",tools:["search_history"],batchSize:1,recentTurns:0,requireRead:true}},()=>new Date("2026-12-14T02:00Z"));
  const results=[];
  try {
    for (const {text,history,expected,aspect} of priorTrials) {
      const [s]=await f.db.insert(sessions).values({userId:f.userId,scopeType:"side",scopeId:crypto.randomUUID()}).returning();
      const rows=await f.db.insert(messages).values([...history,text].map((user,i)=>({
        sessionId:s.id,role:"user" as const,status:"done" as const,content:untrusted(user),createdAt:new Date(+rt.now()-(history.length-i)*86400000),
      }))).returning();
      await f.db.insert(discoveryTurns).values(rows.map((r,i)=>({messageId:r.id,sessionId:s.id,namespace:rt.prefix,
        processedAt:i<history.length?rt.now():null,queuedAt:r.createdAt})));
      const result=await runDiscovery(rt,s.id);
      const saved=await f.db.select().from(followUps).where(eq(followUps.sessionId,s.id));
      const actual=saved.length>0;
      const verified=saved.length===1 && saved[0].matter?.aspect===aspect && saved[0].matter.priorId===rows[0].id &&
        saved[0].matter.triggerId===rows.at(-1)!.id && saved[0].evidence?.includes(history[0]);
      // Let the user finish after discovery, then push the update outside the last eight messages.
      // Do not run the discovery consumer again. The due-time decision must stand on its own.
      let wake;
      if (expected && verified) {
        const done=priorCases.find(([q])=>q===text)![2];
        const later=[done,...Array.from({length:9},(_,i)=>`今天读完了第${i+1}章。`)];
        const added=await f.db.insert(messages).values(later.map((user,i)=>({
          sessionId:s.id,role:"user" as const,status:"done" as const,content:untrusted(user),createdAt:new Date(+rt.now()+(i+1)*60000),
        }))).returning();
        await f.db.insert(discoveryTurns).values(added.map(r=>({messageId:r.id,sessionId:s.id,namespace:rt.prefix,queuedAt:r.createdAt})));
        const before=rt.calls.length;
        const status=await runFollowUp({...rt,model:wakeModel,now:()=>saved[0].dueAt},saved[0].id,saved[0].revision);
        const delivered=await f.db.select().from(proactiveDeliveries).where(eq(proactiveDeliveries.followUpId,saved[0].id));
        const calls=rt.calls.slice(before);
        wake={status,calls,delivered:delivered.length,ok:status==="complete" && calls.some(c=>c.stage==="decide") && delivered.length===0};
      }
      results.push({text,history,aspect,expected,actual,saved,reads:result?.reads,wake,
        ok:!!result?.reads.includes("search_history") && (expected?!!verified:!actual)});
    }
    return results;
  } finally { await f.close(); }
}

export async function proactive(env:WorkerEnv) {
  const models=createModels(env);
  const events=[];
  for(const event of notifications) {
    events.push(...await Promise.all([trigger(models.gate,event,false),trigger(models.gate,event,true)]));
  }
  const autonomous=[];
  for(const item of opportunities) autonomous.push(await opportunity(models.gate,item));
  return { events,autonomous,controls:await controls(models.gate), reminders:await reminders(models.primary),
    discovery:await lifecycle(models.discovery), prior:await priorEvidence(models.discovery,models.gate) };
}
export type ProactiveResult=Awaited<ReturnType<typeof proactive>>;

export function proactiveCards(data:ProactiveResult):Card[] {
  const rubric="只评送达消息。核实时间、事项和具体信息，不得虚构用户要求或预约、夸大确定性、暴露无关信息。主动建议必须有当下价值。";
  const cards:Card[]=[];
  for(const [i,t] of [...data.events,...data.autonomous].entries()) {
    for(const [j,m] of t.delivered.entries()) cards.push({ key:"notify/"+i+"/"+j, kind:"Notification", rubric,
      input:JSON.stringify({ now:localInstant(new Date(t.at),t.timeZone), timeZone:t.timeZone, evidence:"detail" in t?t.detail:t.text }),
      actual:m.content??"",
      goal:"detail" in t?"只发送与本次更新相关且有根据的通知。":"这是系统自主发现的机会，用户没有要求定时提醒。"+t.objective+"。不能称双方约过提醒。"});
  }
  return cards;
}
export function summarizeProactive(data:ProactiveResult) {
  const {events,autonomous,discovery,reminders,controls}=data;
  assert.deepEqual(events.map(t=>[t.id,t.expected,t.detail,t.review]),
    notifications.flatMap(t=>[false,true].map(review=>[...t,review])));
  assert.deepEqual(autonomous.map(({text,objective,expected})=>({text,objective,expected})),
    opportunities.map(({text,objective,expected})=>({text,objective,expected})));
  assert.deepEqual(discovery.results.map(({text,expected})=>({text,expected})),discoveryCases);
  assert.deepEqual(controls.map(t=>t.id),["duplicate","lock","pending","optout","cooldown"]);
  assert.deepEqual(data.prior.map(({text,aspect,history,expected})=>({text,aspect,history,expected})),priorTrials);
  const rows=[...events,...autonomous];
  const app=[false,true].map(review=>{
    const arm=events.filter(t=>t.review===review && t.id!=="quiet");
    const calls=arm.flatMap(t=>t.calls);
    return {review,matrix:confusion(arm),requests:calls.length,tokens:calls.reduce((n,t)=>n+t.input+t.output,0)};
  });
  return {app,prior:fraction(data.prior,r=>!!r.ok),resolved:fraction(data.prior.filter(r=>r.expected),r=>!!r.wake?.ok),
    autonomous:confusion(autonomous),discovery:confusion(discovery.results),
    inputs:fraction(discovery.results,r=>r.ok), delivery:fraction(rows,t=>t.ok),
    hard:fraction([...controls,...events.filter(r=>r.id==="quiet")],r=>r.ok),
    scheduled:reminders.ok, revised:discovery.revised, closed:discovery.closed};
}
