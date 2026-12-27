import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { followUps, messages, proactiveDeliveries, sessions } from "../db/schema";
import { memoryKey } from "../memory/scope";
import { signalHash } from "../memory/review/signals";
import { applies } from "../memory/review/runtime";
import { audit, witnesses, live } from "../memory/review/evidence";
import { gatewayFixture } from "./gatewayFixture";
import { fact } from "./memoryPagesFixture";
import { MockLanguageModelV4 } from "./model";

test("Recheck the authorized reminder version, delivery time and adjacent feedback against PG", async () => {
  const f = await gatewayFixture(new MockLanguageModelV4());
  const { redis, db, userId, env: {REDIS_PREFIX:prefix} } = f;
  try {
    const [s] = await db.insert(sessions).values({userId,scopeId:"default",scopeType:"main"}).returning();
    const r = await db.insert(messages).values(["一次提醒","反馈"].map(content=>({
      sessionId:s.id, role:"user" as const,status:"done" as const,content}))).returning();
    const bank=memoryKey(prefix,s), key=prefix+":topics:"+bank+":signals";
    const now=Date.now(), dueAt=new Date(now-5000);
    const [job]=await db.insert(followUps).values({key:"user:"+r[0].id,namespace:prefix,sessionId:s.id,
      objective:"test",source:"user",state:"failed",dueAt,nextAt:dueAt,updatedAt:new Date(now-3000)}).returning();
    const events=[
      {type:"reminder",id:job.id,revision:0,due:dueAt.toISOString(),outcome:"scheduled"},
      {type:"feedback",previous:r[0].id,domain:"delivery",outcome:"wrong"}
    ].map((e,i)=>({...fact(JSON.stringify(e),1),type:"world" as const,
      document_id:"turn-"+r[i].id+"-fact-0",metadata:{message_id:r[i].id,session_id:s.id},
      mentioned_at:new Date(i?now-1000:now-10000).toISOString()}));
    const account={db,prefix,bank};
    for(const e of events)await redis.zadd(key,now,signalHash(e));
    const request=async (_method:string,path:string)=>path.startsWith("/memories/list")?{items:events}:
      {items:Object.fromEntries(events.map(e=>[e.id,e])),missing:[]};
    const run=async()=>audit(await witnesses(account,redis,request,[],false),
      [{code:"delivery",support:[1,2],against:[]}]);
    const entries=await run();
    expect(entries[0]?.status).toBe("pending");
    const active={...entries[0],status:"active" as const};
    const scene={domain:"reminders" as const,company:null,operation:"delivery" as const,override:false};
    expect(applies(active,scene)).toBeTrue();
    expect(applies(active,{...scene,override:true})).toBeFalse();
    expect(applies(active,{...scene,operation:"other"})).toBeFalse();
    const update=async (values:Partial<typeof job>)=>db.update(followUps).set(values).where(eq(followUps.id,job.id));
    await update({revision:1});
    expect(await live(account,redis,request,request,entries)).toBeEmpty();
    await update({revision:0,updatedAt:new Date(now)});
    expect(await run()).toBeEmpty();
    await update({updatedAt:new Date(now-3000)});
    expect(await run()).toHaveLength(1);
    const [msg]=await db.insert(messages).values({role:"assistant",sessionId:s.id,status:"done",content:"test"}).returning();
    await db.insert(proactiveDeliveries).values({messageId:msg.id,followUpId:job.id,revision:0,deliveredAt:new Date(now-2000)});
    expect(await run()).toBeEmpty();
    expect(await live(account,redis,request,request,entries)).toBeEmpty();
  } finally { await f.close(); }
});
