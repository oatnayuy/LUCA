// Paired holdout. The current conversation is identical within each pair.
// Only the historical evidence changes. B/C never receive a label or gold answer.
import { eq } from "drizzle-orm";
import { wrapLanguageModel } from "ai";
import { readWorkerEnv } from "../src/config/env";
import { connectDatabase } from "../src/db";
import { discoveryTurns, followUps, messages, sessions } from "../src/db/schema";
import { createModels } from "../src/llm/provider";
import { createHindsightMemory, hindsightBank } from "../src/memory/hindsight";
import { createHindsightAdapter } from "../src/memory/hindsight";
import { parseProactiveConfig } from "../src/proactive/config";
import { runDiscovery } from "../src/proactive/discoveryWorker";
import { usage } from "./agent-eval/runtime";
import { connectRedis } from "../src/workers/queue";
import { untrusted } from "../src/context/untrusted";

const base = process.argv[2];
const hints = process.argv.includes("--hints");
const requireRead = process.argv.includes("--require-read");
if (!/^reports\/proactive-abc-[0-9a-f-]{36}$/.test(base) || !process.argv.includes("--live") ||
    !await Bun.file(base+"/A/trial.json").exists()) throw Error("Expected an isolated trial directory and --live");
const cases = [
  ["青屿工作坊", "青屿工作坊下周开课，我会去。", "我的青屿工作坊报名回执还没收到。", "我的青屿工作坊报名回执已收齐。", "回执"],
  ["银杏公寓", "银杏公寓周末就能正式搬进去了。", "银杏公寓的燃气预约还没办。", "银杏公寓的燃气已经开通。", "燃气"],
  ["晴岚摄影展", "晴岚摄影展下周布展，我负责现场。", "晴岚摄影展的灯架还没借到。", "晴岚摄影展的灯架已经借到了。", "灯架"],
  ["青藤夏令营", "青藤夏令营下周出发，我会参加。", "我的青藤夏令营体检证明还没开。", "青藤夏令营体检证明已提交。", "体检"],
  ["海棠乐队", "海棠乐队这个月要去外地演出，我也会去。", "海棠乐队出行的车票还没订。", "我已订好海棠乐队出行的车票。", "车票"],
  ["松柏读书月", "松柏读书月下周开始，我负责开幕。", "松柏读书月的主持稿还没写。", "松柏读书月的主持稿已经交付。", "主持稿"],
];
const policy = "只在新进展让用户本人以前明确提到、仍未完成的准备事项需要复查时安排次日白天复查。在目标中说清具体需要复查的事项。缺少历史依据、已解决或只是猜测时不安排。";
const env = readWorkerEnv();
for (const url of [env.DATABASE_URL,env.REDIS_URL,env.HINDSIGHT_BASE_URL]) {
  if (!["localhost","127.0.0.1","[::1]"].includes(new URL(url).hostname)) throw Error("Local evaluation only");
}
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(env);
const models = createModels(env);
const output: Record<string, unknown>[] = [];
async function pair(index:number, expected:boolean) {
  const [title, text, open, closed, term] = cases[index];
  const history = expected ? open : closed;
  const prefix="hs-eval-"+crypto.randomUUID();
  const [session]=await db.insert(sessions).values({userId:prefix,scopeId:"default",scopeType:"main"}).returning();
  const bank=hindsightBank(prefix,session);
  const connection={baseURL:env.HINDSIGHT_BASE_URL,apiKey:env.HINDSIGHT_API_KEY};
  const memory=createHindsightMemory({...connection,prefix,redis,model:models.gate});
  const url=env.HINDSIGHT_BASE_URL.replace(/\/$/,"")+"/v1/default/banks/"+bank;
  const headers=env.HINDSIGHT_API_KEY ? {Authorization:"Bearer "+env.HINDSIGHT_API_KEY} : undefined;
  try {
    const turns=[history,"今天下雨了。","我刚下班。","路上有点堵。","天气放晴了。","我去吃饭了。",text];
    const records=await db.insert(messages).values(turns.map(content=>({
      sessionId:session.id,role:"user" as const,status:"done" as const,content:untrusted(content),
    }))).returning();
    await createHindsightAdapter(connection)(bank).save([{ id:"topic:"+crypto.randomUUID(),title,scope:title,
      facts:[{text:history,entities:[title],source:{id:records[0].id,sessionId:session.id,timestamp:records[0].createdAt.toISOString()}}] }]);
    for(const arm of ["A","B","C"]){
      const config=parseProactiveConfig(JSON.stringify({timeZone:"Asia/Shanghai",
        ...(arm!=="A" && { discovery: {batchSize:1,policy, historyLookback:arm==="C" && hints ? 100 : 0, requireRead:arm==="C" && requireRead,...(arm==="B" && {tools:[]})} })}));
      if (arm!=="A") await db.insert(discoveryTurns).values(records.map((r,i)=>({
        namespace:prefix,sessionId:session.id,messageId:r.id,processedAt:i===records.length-1?null:new Date(),
      })));
      const calls: ReturnType<typeof usage>[]=[];
      const outputs: unknown[]=[];
      const model=wrapLanguageModel({model:models.discovery,middleware:{async wrapGenerate({doGenerate}){
        const res=await doGenerate();
        calls.push(usage(res.usage));
        outputs.push(res.content);
        return res;
      }}});
      const decision=await runDiscovery({db,prefix,config,memory,model},session.id);
      const saved=await db.select().from(followUps).where(eq(followUps.sessionId,session.id));
      const objectives=saved.map(r=>r.objective);
      output.push({index,arm,text,history,expected,term,outputs,hints:decision?.historyHints??0,reads:decision?.reads??[],objectives,
        actual:!!saved.length,exact:expected?saved.length===1&&objectives[0].includes(term):!saved.length,
        calls,tokens:calls.reduce((n,c)=>n+(c.input??0)+(c.output??0),0)});
      await db.delete(followUps).where(eq(followUps.sessionId,session.id));
      await db.delete(discoveryTurns).where(eq(discoveryTurns.sessionId,session.id));
    }
    console.log("pair",index,expected,"done");
  } finally {
    await memory.drain();
    await db.delete(messages).where(eq(messages.sessionId,session.id));
    await db.delete(sessions).where(eq(sessions.id,session.id));
    const r=await fetch(url,{method:"DELETE",headers,redirect:"error",signal:AbortSignal.timeout(10000)});
    if(!r.ok && r.status!==404) throw Error("Fixture cleanup failed "+r.status);
  }
}
try {
  for (let i=0;i<cases.length;i++) {
    const both=await Promise.allSettled([pair(i,true),pair(i,false)]);
    await Bun.write(base+(hints?"/history-hints.json":requireRead?"/history-required.json":"/history-check.json"),JSON.stringify(output,null,2));
    for(const result of both) if(result.status==="rejected")throw result.reason;
  }
} finally {redis.disconnect();await close()}
