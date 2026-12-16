import { and, asc, eq, inArray } from "drizzle-orm";
import { untrusted } from "../src/context/untrusted";
import { asyncTasks,inboxEvents,messages,sessions } from "../src/db/schema";
import { runMemoryDream } from "../src/memory/dreaming/cycle";
import { words } from "../src/memory/topics";
import { cleanTopicQueue } from "./memory-eval/cleanup";
import { dialogue,checks,pages,matters } from "./agent-eval/dream-season";
import { db,redis,adapter,memory,native,protocol,arm,scope,prefix,partition,log,config,models,track,dir,save,read,
  segment,meter,close,trace,hs,proactive,discoverBatch,joinBatches } from "./agent-eval/season-runtime";

function signals(topics:{title:string}[]) {
  const sets=topics.map(t=>words(t.title));
  let similar=0;
  for(const [i,a] of sets.entries()) for(const b of sets.slice(0,i)) {
    if(a.size && b.size && [...a].filter(w=>b.has(w)).length / Math.sqrt(a.size*b.size)>=protocol.minOverlap) similar++;
  }
  return similar;
}

async function writeTrial() {
  const start=Date.UTC(2026,8,14,1);
  await save("questions",{checks,pages,matters});
  await save("dialogue",dialogue);
  const state=await Bun.file(dir+"/progress.json").exists()?await read("progress"):
    {next:0,events:[],facts:0,created:0,unresolved:0,day:1};
  await db.insert(sessions).values({...scope,scopeId:"default",createdAt:new Date(start),updatedAt:new Date(start)}).onConflictDoNothing();
  const queue=prefix+":topics:"+partition;
  for(let w=0;w<protocol.windows;w++) {
    const n=w+1;
    if(state.events.length>=n)continue;
    segment(n,"write");
    const items=dialogue.slice(w*50,n*50);
    const day=items[0].day,time=start+(day-1)*86400000;
    log("第",day,"天，录入第",w*50+1,"至",n*50,"轮");
    // Advance the one-day online short history along with the experimental clock.
    if(w && state.next===w*50)await redis.del(queue+":history");
    let rows=await db.select({id:messages.id}).from(messages).where(and(eq(messages.sessionId,scope.id),eq(messages.role,"user"))).orderBy(asc(messages.seq));
    if(rows.length===w*50) {
      await db.insert(messages).values(items.flatMap((t,i)=>[
        {role:"user" as const,status:"done" as const,sessionId:scope.id,content:untrusted(t.text),createdAt:new Date(time+i*90000)},
        ...(proactive ? [{role:"assistant" as const,status:"done" as const,sessionId:scope.id,content:"好的。",createdAt:new Date(time+i*90000+1)}] : []),
      ]));
      await db.update(sessions).set({updatedAt:new Date(time+50*90000)}).where(eq(sessions.id,scope.id));
      rows=await db.select({id:messages.id}).from(messages).where(and(eq(messages.sessionId,scope.id),eq(messages.role,"user"))).orderBy(asc(messages.seq));
    }
    if(rows.length!==n*50)throw Error("Unexpected row count");
    await save("sources",rows.map(r=>r.id));
    const replies=proactive ? await db.select({id:messages.id}).from(messages)
      .where(and(eq(messages.sessionId,scope.id),eq(messages.role,"assistant"))).orderBy(asc(messages.seq)) : [];
    for(let i=state.next;i<n*50;i+=protocol.batch) {
      const end=i+protocol.batch;
      const discover=discoverBatch(rows.slice(i,end).map(r=>r.id),replies.slice(i,end).map(r=>r.id),
        new Date(time+(end-1-w*50)*90000+1000));
      await Promise.all([discover, (async()=>{
      for(let j=i;j<i+protocol.batch;j++)memory.ingestTurnAsync(scope,dialogue[j].text,"好的。",{messageId:rows[j].id,explicit:false});
      for(let attempt=0;;attempt++){
        await memory.flush(scope);
        if(!await redis.llen(queue))break;
        if(attempt>=3)throw Error("Topic queue did not drain");
        await Bun.sleep(1500);
      }
      })()]);
      for(const part of trace.splice(0)) {
        state.facts+=part.facts;
        state.created+=part.newTopics;
        state.unresolved+=part.deferred;
      }
      state.next=i+protocol.batch;
      await save("progress",state);
      if(state.next%25===0)log("写入",state.next,"/ 500");
    }
    if(!proactive || n===protocol.windows)await native.settle();
    await meter();
    const snap=await native.inspect();
    const similar=signals(snap.topics);
    const reasons:string[]=[];
    let mode:"daily"|"deep"|undefined;
    if(!proactive&&arm==="B") {mode=n%protocol.fixedDeepEvery===0?"deep":"daily";reasons.push("fixed")}
    if(!proactive&&arm==="C") {
      if(state.facts>=protocol.newFacts)reasons.push("volume");
      if(state.created>=protocol.newTopics)reasons.push("growth");
      if(day-state.day>=protocol.maxDays&&state.facts>0)reasons.push("audit");
      if(reasons.length)mode="deep";
      else {
        if(similar>=protocol.matches)reasons.push("overlap");
        if(state.unresolved>=protocol.deferred)reasons.push("deferred");
        if(reasons.length)mode="daily";
      }
    }
    const event={n,day,mode:mode??"skip",reasons,similar,added:state.facts,created:state.created,deferred:state.unresolved,
      facts:snap.facts.length,topics:snap.topics.length,runs:[] as unknown[],seconds:0};
    if(mode) {
      segment(n,mode);
      log("启动",mode,reasons.join(","),"当前主题",snap.topics.length,"事实",snap.facts.length);
      const t=performance.now();
      for(let pass=0;;pass++){
        const r=await runMemoryDream({db,redis,prefix,sessionId:scope.id,adapter,config,mode,
          // The cooldown compares to the DB commit timestamp on the real clock.
          // Only age the synthetic sources. The window planner owns the calendar.
          now:new Date(),model:track(models[config.model],"plan")});
        event.runs.push(r);
        log(mode,r.status,"批次",r.batches,"修改",r.edits,"刷新",r.pages);
        if(r.status==="done"||r.status==="unchanged")break;
        if(r.status!=="partial"||pass>12)throw Error("Dreaming "+r.status);
      }
      await native.settle();
      event.seconds=(performance.now()-t)/1000;
      await meter();
      if(mode==="deep") {
        state.facts=0;state.created=0;state.day=day;
      }
      state.unresolved=0;
    }
    const snapshot=mode?await native.inspect():snap;
    state.events.push({...event,afterFacts:snapshot.facts.length,afterTopics:snapshot.topics.length});
    await save("window-"+n,snapshot);
    await save("progress",state);
    log("完成检查",n,"/ 10",event.mode,snapshot.facts.length,"条",snapshot.topics.length,"页");
  }
  await memory.drain();
  await joinBatches();
  await meter(true);
  await save("written",{count:state.next});
}
async function clean() {
  if(!await Bun.file(dir+"/evaluated.json").exists())throw Error("Not yet evaluated");
  await hs("","DELETE");
  await cleanTopicQueue(redis,prefix);
  await db.transaction(async t=>{
    if(proactive) {
      const owned=and(eq(asyncTasks.userId,prefix),eq(asyncTasks.sourceSessionId,scope.id));
      const ids=t.select({id:asyncTasks.id}).from(asyncTasks).where(owned);
      await t.delete(inboxEvents).where(and(eq(inboxEvents.userId,prefix),inArray(inboxEvents.taskId,ids)));
      await t.delete(asyncTasks).where(owned);
    }
    await t.delete(messages).where(eq(messages.sessionId,scope.id));
    await t.delete(sessions).where(and(eq(sessions.id,scope.id),eq(sessions.userId,prefix)));
  });
  log("已清理测试数据");
}
try{
  if(process.argv.includes("--write"))await writeTrial();
  else if(process.argv.includes("--clean"))await clean();
  else throw Error("Missing trial action");
}finally{await close()}
