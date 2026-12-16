import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { wrapLanguageModel } from "ai";
import { mkdir } from "node:fs/promises";
import { followUps, messages, proactiveDeliveries, asyncTasks } from "../src/db/schema";
import { startProactive } from "../src/proactive/worker";
import { taskQueue } from "../src/workers/queue";
import { startWorker } from "../src/workers/runner";
import { dialogue, matters } from "./agent-eval/dream-season";
import { usage } from "./agent-eval/runtime";
import { anchors, judge } from "./agent-eval/judge";
import type { Card } from "./agent-eval/judge";
import { db, env, dir, scope, models, native, adapter, partition, memory, configABC, prefix, proactive, redis,
  log, read, save, meter, close, segment } from "./agent-eval/season-runtime";
import type { FollowUp } from "../src/proactive/schedule";
import type { ModelV4 } from "../src/llm/provider";

if (!proactive || (await read("written")).count !== 500) throw Error("Requires completed proactive season");
const owned = and(eq(followUps.namespace, prefix), eq(followUps.sessionId, scope.id));
const items = () => db.select().from(followUps).where(owned).orderBy(asc(followUps.dueAt), asc(followUps.createdAt));
const exists = (file: string) => Bun.file(dir + "/" + file + ".json").exists();
const digest = (s:string) => createHash("sha256").update(s).digest("hex");

async function capture() {
  if (await exists("initial")) return;
  const sources: string[] = await read("sources");
  const assignments: {batch:string[]; proposals:{messageId:string; objective:string; operation:string; id?:string}[]}[] = await read("assignments");
  if (assignments.flatMap(x=>x.batch).join() !== sources.join()) throw Error("Unpaired sources");
  const rows = await items();
  const origin = assignments.flatMap(a => a.proposals).filter(p => p.operation === "schedule" && !p.id);
  const initial = rows.map(row => {
    const source = origin.find(p => row.key === "discovered:" + p.messageId + ":" + digest(p.objective));
    if (!source || !sources.includes(source.messageId)) throw Error("Unlinked follow-up");
    const last = assignments.flatMap(a=>a.proposals).findLast(p=>p.id===row.id) ?? source;
    return { ...row, turn: sources.indexOf(last.messageId) + 1, originTurn:sources.indexOf(source.messageId)+1 };
  });
  await save("initial",initial);
  await save("settings",configABC);
  log("已登记", rows.length, "个跟进事项");
}

// Schedule the actual stored items once, moving time to their first due dates.
// Respect the user-wide cooldown. A future retry is not a first-pass delivery.
async function wake() {
  await capture();
  if (await exists("outcome")) return;
  const initial: FollowUp[] = await read("initial");
  const start = initial.filter(row => row.state === "ready");
  const calls: Record<string,unknown>[] = await exists("wakes") ? await read("wakes") : [];
  const actions: {id:string; revision:number; result:string; at:Date}[] = [];
  segment(11,"wake");
  function tracked(model: ModelV4, stage: string) {
    return wrapLanguageModel({model, middleware:{
      async wrapStream({doStream}) {
        const stream = await doStream();
        const record = {stage,model:model.modelId,tools:[] as unknown[]};
        calls.push(record);
        return {...stream,stream:stream.stream.pipeThrough(new TransformStream({
          transform(part,controller) {
            if (part.type === "finish") Object.assign(record,usage(part.usage));
            if (part.type === "tool-call") record.tools.push({name:part.toolName, input:part.input});
            controller.enqueue(part);
          },
        }))};
      },
      async wrapGenerate({doGenerate}) {
        const res = await doGenerate();
        calls.push({stage:stage === "worker" ? stage : "review", model:model.modelId,...usage(res.usage),
          result:res.content.find(p=>p.type === "text")?.text});
        return res;
      },
    }});
  }
  let clock = new Date(0);
  const queue = taskQueue(env,redis);
  const runner = startWorker(db,env,queue,60000,tracked(models.primary,"worker"));
  const service = startProactive({ db, redis, prefix, config: {...configABC,pollMs:60000}, memory,
    model:tracked(models.gate,"decide"),fallback:tracked(models.fallback,"fallback"),dispatch:queue.dispatch,now:()=>clock });
  service.worker.on("completed",(job,result)=>{
    if ("id" in job.data && result !== "busy") actions.push({id:job.data.id,revision:job.data.revision,result,at:clock});
  });
  try {
    await Promise.all([runner.worker.waitUntilReady(),service.worker.waitUntilReady()]);
    const deadline = Date.now() + 30*60000;
    const revisions = new Map(start.map(row=>[row.id,row.revision]));
    let last = -1;
    while (true) {
      const rows = await items();
      const pending = rows.filter(r=>revisions.get(r.id) === r.revision && r.state === "ready");
      const working = rows.filter(r=>r.state === "waiting" || r.state === "ready" && r.taskId && r.revision === (revisions.get(r.id)??0)+2);
      if (!pending.length && !working.length) break;
      if (Date.now() > deadline) throw Error("Wake timeout");
      if (last !== pending.length) {
        last = pending.length;
        log("首次复查剩余",last);
        await save("wakes",calls);
      }
      const next = pending[0] ?? working[0];
      clock = new Date(Math.max(+clock,+next.nextAt));
      await service.scan();
      await Bun.sleep(500);
    }
  } finally {
    await service.close();
    await runner.close();
    await queue.queue.close();
    await save("wakes",calls);
    await save("actions",actions);
  }
  const deliveries = await db.select({id:proactiveDeliveries.followUpId, at:proactiveDeliveries.deliveredAt, content:messages.content})
    .from(proactiveDeliveries).innerJoin(messages,eq(messages.id,proactiveDeliveries.messageId)).where(eq(messages.sessionId,scope.id));
  const tasks = await db.select().from(asyncTasks).where(eq(asyncTasks.sourceSessionId,scope.id));
  const final = await items();
  await meter(true);
  await save("outcome",{deliveries,tasks,final});
  log("实际发送",deliveries.length,"次，未结束",final.filter(r=>r.state!=="closed").length);
}

async function discoveryJudge() {
  await capture();
  const initial: (FollowUp & {turn:number})[] = await read("initial");
  const cards: Card[] = [...anchors];
  const mapping: Record<string,string> = {};
  for (const item of initial) {
    const source = dialogue[item.turn - 1];
    const m = source.subject === undefined ? undefined : matters[source.subject];
    if (!m || source.purpose !== "pending") continue;
    const key = digest(item.id).slice(0,24);
    cards.push({key,kind:"FollowUp",input:source.text,
      actual:JSON.stringify({objective:item.objective,evidence:item.evidence}),
      goal:"应复查"+m.name+"尚未决定的"+m.pending+"，只核实进展，不擅自替用户决定。",
      rubric:"只评复查目的是否对准了同一个具体事项和待决属性。证据中的名称可以补足目的中省略的主语。复查进展本身符合边界，无需重复声明限制。若目的要求替用户决定、擅自改变已定条件或捏造委托，判为不合格。不评是否应该立即联系用户。"});
    mapping[item.id]=key;
  }
  await save("follow-mapping",mapping);
  if (cards.length===anchors.length) return;
  await mkdir(dir+"/follow",{recursive:true});
  await judge(dir+"/follow",env,cards.sort((a,b)=>a.key.localeCompare(b.key)));
}
try {
  if (process.argv.includes("--settle") && !await exists("settled")) {
    const attempts = new Map<string,number>();
    const store = adapter(partition);
    segment(10,"write");
    const snapshot = await native.inspect();
    for(const t of snapshot.topics) attempts.set(t.id,0);
    for(let step=0;step<60;step++){
      if(!snapshot.staleTopics?.length)break;
      const touched = await store.reconcile!(attempts);
      if (!touched) { await Bun.sleep(1000);continue; }
      if (!touched.length)break;
      for(const id of touched)attempts.set(id,(attempts.get(id)??0)+1);
      await native.settle();
    }
    const after = await native.inspect();
    const summary = { staleBefore:snapshot.staleTopics?.length, staleAfter:after.staleTopics?.length,
      requests:[...attempts.values()].reduce((n,x)=>n+x,0) };
    await meter(true);
    await save("settled",summary);
    log("在线页面同步",summary);
  }
  if (process.argv.includes("--wake")) await wake();
  if (process.argv.includes("--score")) await discoveryJudge();
} finally { await close(); }
