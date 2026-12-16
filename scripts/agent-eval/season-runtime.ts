import Redis from "ioredis";
import { runDiscovery } from "../../src/proactive/discoveryWorker";
import { discoveryTurns } from "../../src/db/schema";
import { parseProactiveConfig } from "../../src/proactive/config";
import { wrapLanguageModel } from "ai";
import { mkdir, rename } from "node:fs/promises";
import { readWorkerEnv } from "../../src/config/env";
import { connectDatabase } from "../../src/db";
import { inferenceServices } from "../../src/gateway/runtime";
import { memoryKey } from "../../src/memory/scope";
import { recordSources } from "../../src/memory/dreaming/sources";
import { createMemoryService } from "../../src/memory/service";
import type { ModelV4 } from "../../src/llm/provider";
import { usage } from "./runtime";
import { dialogue, checks, pages, matters } from "./dream-season";

export const base = process.argv[2];
export const arm = process.argv[3];
export const proactive = /^reports\/proactive-abc-[0-9a-f-]{36}$/.test(base);
export const policy = "对于用户本人明确表示仍需作出选择的具体事项，安排下一天白天复查进展。仅复查，不代表必须提醒。区分开放的选择、已经做出的决定和不打算采纳的假设。日常闲聊、一般知识提问和已确定的计划无需跟进。";
export const experiment = { timeZone: "Asia/Shanghai", ...(arm !== "A" && {
  discovery: { policy, ...(arm === "B" && { tools: [] }) },
}) };
// D was an exploratory version of the verifier. Only its saved reports remain available.
const arms=process.argv.includes("--snapshot") ? ["A","B","C","E"] : ["A","B","C"];
if ((!proactive && !/^reports\/dreaming-abc-[0-9a-f-]{36}$/.test(base)) || !arms.includes(arm) ||
    !process.argv.includes("--live")) throw new Error("Expected an isolated --live ABC evaluation");
export const dir=base+"/"+arm;
await mkdir(dir,{recursive:true});
export async function save(name:string, value:unknown) {
  const path=dir+"/"+name+".json";
  await Bun.write(path+".new",JSON.stringify(value,null,2));
  await rename(path+".new",path);
}
export const read=async (name:string)=>Bun.file(dir+"/"+name+".json").json();
const settings={enabled:true, scopes:["main"], pageMode:"current",pageRefreshSeconds:30,settleMs:600_000,timeoutMs:120_000,
  ...Object.fromEntries(["daily","deep"].map(k=>[k,{enabled:true, idleMinutes:0, cooldownHours:0,
    supersede:false,deduplicate:false,expire:false,decayDays:0}]))};
export const protocol={windows:10, gapDays:89/9, batch:5, fixedDeepEvery:2, maxDays:30, newFacts:100,
  newTopics:20, deferred:2, minOverlap:0.65, matches:2, settings};
const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify({dialogue,checks,pages,matters,protocol,...(proactive && {policy, independentDiscovery: true})})).digest("hex");
if(!await Bun.file(dir+"/trial.json").exists()) {
  if(!process.argv.includes("--write"))throw Error("No trial to reopen");
  const prefix="hs-eval-"+crypto.randomUUID();
  const scope={userId:prefix,id:crypto.randomUUID(),scopeType:"main" as const};
  await save("trial",{prefix,scope,partition:memoryKey(prefix,scope),hash,protocol,arm});
}
export const {prefix,scope,partition,hash:expected}=await read("trial");
if(hash!==expected||!/^hs-eval-[a-f0-9-]{36}$/.test(prefix)||scope.userId!==prefix||
  memoryKey(prefix,scope)!==partition)throw Error("Invalid or changed trial");
export const env={...readWorkerEnv(),REDIS_PREFIX:prefix,...(proactive && {PROACTIVE_CONFIG:JSON.stringify(experiment)}),DREAMING_CONFIG:JSON.stringify(settings)};
for(const address of [env.REDIS_URL,env.HINDSIGHT_BASE_URL,env.DATABASE_URL]) {
  if(!["localhost","127.0.0.1","[::1]"].includes(new URL(address).hostname))throw Error("Isolated local services only");
}
const conn=connectDatabase(env.DATABASE_URL);
export const db=conn.db, redis=new Redis(env.REDIS_URL);
export const {models,adapter,dreamConfig:config}=inferenceServices(env,redis,db);
export const native=adapter(partition).maintenance!;
export const log=(...a: unknown[])=>console.log(new Date().toISOString().slice(11,19),arm,...a);
export async function hs(path:string, method="GET") {
  const r=await fetch(env.HINDSIGHT_BASE_URL.replace(/\/$/,"")+"/v1/default/banks/"+partition+path,{
    method,redirect:"error",signal:AbortSignal.timeout(30000),
    headers:env.HINDSIGHT_API_KEY?{Authorization:"Bearer "+env.HINDSIGHT_API_KEY}:{},
  });
  if(method==="DELETE" && (r.ok || r.status===404))return;
  if(!r.ok) throw Error("Hindsight bank request "+path+" HTTP "+r.status);
  return r.json();
}
type Call={phase:string;kind:string;window:number;model:string;input?:number;output?:number;cached?:number;id?:string};
const calls:Call[]=await Bun.file(dir+"/usage.json").exists()?await read("usage"):[];
const seen = new Set(calls.map(r=>r.id).filter(Boolean));
let phase="write",window=0;
export function segment(n:number, label:string) { window=n;phase=label; }
export function track(model:ModelV4,kind:string) {
  return wrapLanguageModel({model,middleware:{async wrapGenerate({doGenerate}){
    const r=await doGenerate();
    calls.push({phase,kind,window,model:model.modelId,...usage(r.usage)});
    return r;
  }}});
}
export async function meter(full=false) {
  // Wait for async HS request accounting. The per-bank endpoint is newest first.
  await Bun.sleep(1600);
  let total=0;
  for(let offset=0;;) {
    const q=await hs("/llm-requests?limit=100&offset="+offset);
    total=q.total;
    const old=q.items.every((r:{id:string})=>seen.has(r.id));
    for(const r of q.items) {
      if(!r.id || seen.has(r.id))continue;
      seen.add(r.id);
      const embed=r.scope.startsWith("embedding");
      calls.push({phase,window,kind:embed?"embed":"HS "+r.scope,model:r.model,id:r.id,input:r.input_tokens??undefined,
        output:r.output_tokens??(embed?0:undefined),cached:r.cached_tokens??(embed?0:undefined)});
    }
    offset+=q.items.length;
    if(!q.items.length||offset>=total||(!full&&old))break;
  }
  await save("usage",calls);
  await save("coverage",{total,observed:seen.size,missing:calls.filter(r=>r.input==null||r.output==null).length});
  if(full&&total!==seen.size)throw Error("Hindsight usage count mismatch "+total+"/"+seen.size);
}
export const trace:{ignored:number;deferred:number;facts:number;newTopics:number}[]=[];
const assignments = await Bun.file(dir+"/assignments.json").exists() ? await read("assignments") : [];
export const configABC = parseProactiveConfig(JSON.stringify(experiment));
const discoveries = proactive && await Bun.file(dir+"/discovery-batches.json").exists() ? await read("discovery-batches") : [];
export async function discoverBatch(ids:string[], replyIds:string[], receivedAt:Date) {
  if (!proactive || !configABC.discovery || discoveries.some((r:{batch:string[]})=>r.batch[0]===ids[0])) return;
  await db.insert(discoveryTurns).values(ids.map((messageId,i)=>({
    sessionId:scope.id,namespace:prefix,messageId,replyId:replyIds[i],queuedAt:receivedAt,
  }))).onConflictDoNothing();
  for(let attempt=0;;attempt++){
    try {
      const batch=await runDiscovery({db,config:configABC,prefix,memory,now:()=>receivedAt,model:track(models.discovery,"discover")},scope.id);
      if (!batch || batch.batch.join()!==ids.join()) throw Error("Discovery input mismatch");
      discoveries.push({...batch,receivedAt});
      await save("discovery-batches",discoveries);
      return;
    } catch(error) {
      if (attempt>=2) throw error;
      log("Discovery retry",attempt+1,error instanceof Error ? error.name : "unknown");
      await Bun.sleep(1000);
    }
  }
}
export async function joinBatches() {
  if (!proactive) return;
  if (configABC.discovery && discoveries.length!==assignments.length) throw Error("Unpaired discovery batches");
  for (const [i,record] of assignments.entries()) {
    const found=discoveries[i];
    if (found && found.batch.join()!==record.batch.join()) throw Error("Mismatched batch IDs");
    record.proposals=found?.proposals ?? [];
    record.reads=found?.reads ?? [];
    record.receivedAt=found?.receivedAt;
  }
  await save("assignments",assignments);
}
export const memory=createMemoryService({prefix,redis,adapter,model:track(models.gate,"extract"),
  topics:{onError(error) { log('Topic processing failed', error instanceof Error ? error.message.slice(0, 180) : 'unknown'); },
    async record(key,turns,d) {
    await recordSources(db)(key,turns,d);
    const batch = turns.map(t=>t.id);
    assignments.push({batch, candidates:d.candidates, selected:d.groups.map(g=>({id:g.id,title:g.title,sources:g.facts.map(f=>f.source.id)}))});
    await save("assignments",assignments);
    if(proactive)await save("usage",calls);
  },onDecision(_key,d) {
    trace.push({ignored:d.ignored.length,deferred:d.deferred.length,
      facts:d.groups.reduce((v,t)=>v+t.facts.length,0),newTopics:d.groups.filter(g=>!d.candidates.some(c=>c.id===g.id)).length});
  }}});
export async function close() {
  try{await save("usage",calls)}finally{redis.disconnect();await conn.close()}
}
