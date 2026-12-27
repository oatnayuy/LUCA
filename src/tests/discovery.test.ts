import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { discoveryTurns, followUps, messages, sessions, type Session } from "../db/schema";
import { parseProactiveConfig } from "../proactive/config";
import { nextWindow, reviewAt } from "../proactive/discoveryTime";
import { pendingDiscovery, runDiscovery } from "../proactive/discoveryWorker";
import { runFollowUp } from "../proactive/run";
import { startProactive } from "../proactive/worker";
import { createMemoryService } from "../memory/service";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { call, finish, generated, MockLanguageModelV4, modelStream, reply } from "./model";

const result = (value: unknown) => generated({ type: "text", text: JSON.stringify(value) });
const empty = result({ changes: [] });
const config = (d = {}) => parseProactiveConfig(JSON.stringify({
  timeZone: "Asia/Shanghai", side: true, discovery: { policy: "Check real unfinished work.", batchSize: 1, ...d },
}));

async function fixture(d = {}) {
  const cfg = config(d);
  const f = await gatewayFixture(new MockLanguageModelV4({ doStream: [reply("noted")] }), undefined, undefined, 5, { proactive:cfg });
  const [session,side] = await f.db.insert(sessions).values([
    { userId:f.userId, scopeType:"main", scopeId:"default" },
    { userId:f.userId, scopeType:"side", scopeId:"room" },
  ]).returning();
  async function insert(user: string, owner:Session=session, processed=false) {
    const [m] = await f.db.insert(messages).values({ role:"user", status:"done", sessionId:owner.id, content:user }).returning();
    await f.db.insert(discoveryTurns).values({sessionId:owner.id,messageId:m.id,namespace:f.env.REDIS_PREFIX,
      processedAt:processed ? new Date() : null});
    return m.id;
  }
  const options = { db:f.db, redis:f.redis, prefix:f.env.REDIS_PREFIX, dispatch:f.tasks.dispatch, config:cfg,
    memory:{ async recall(){return "";}, async getSnapshot(){return "private";} } };
  return { ...f, insert, session, side, options };
}

test("discovery is opt-in, accepts a legacy policy and validates step and clock limits", () => {
  expect(parseProactiveConfig().discovery).toBeUndefined();
  expect(parseProactiveConfig('{"discovery":"policy"}').discovery).toMatchObject({
    policy:"policy", mode:"open", scopes:["main"], batchSize:5, idleMs:300000, recentTurns:5, maxSteps:3, timeoutMs:30000,
  });
  for (const invalid of [{mode:"unknown"},{maxSteps:0},{requireRead:true,tools:[]},{requireRead:true,maxSteps:1},
    {window:{end:"12:00",preferred:"18:00"}},{window:{start:"25:00"}}]) expect(()=>config(invalid)).toThrow();
});

const trigger = {
  turn:1, operation:"schedule", followUpRef:null, stance:"commitment", quote:"Orion opens tomorrow.",
  matter:{subject:"Orion",aspect:"permit"}, basis:"opens", objective:"Check all travel arrangements",
  reviewDate:new Date(Date.now()+172800000).toISOString().slice(0,10), reviewTime:null,
};
const pendingPermit = "My Orion permit is pending.";
const proof = {ref:"h1",status:"open",basis:"is pending"};

test("current requires the named issue in this turn, open can refer to earlier evidence",async()=>{
  for (const mode of ["current","open"]) {
    const f=await fixture({mode,tools:[],maxSteps:1});
    try {
      const priorId=await f.insert(pendingPermit,f.session,true);
      await f.insert(trigger.quote);
      const model=new MockLanguageModelV4({doGenerate:[result({changes:[trigger]})]});
      const r=await runDiscovery({...f.options,model},f.session.id);
      expect(r?.proposals.length).toBe(mode==="open"?1:0);
      if (mode === "open") {
        expect(r?.proposals[0]).toMatchObject({ priorId });
        const [stored] = await f.db.select().from(followUps).where(eq(followUps.sessionId, f.session.id));
        expect(stored.matter?.priorId).toBe(priorId);
      }
    } finally { await f.close(); }
  }
});

test("existing binds the original matter, rejects invented or uncertain evidence and rechecks outside recent chat",async()=>{
  const f=await fixture({mode:"existing",tools:[]});
  try {
    const priorId=await f.insert(pendingPermit,f.session,true);
    const triggerId=await f.insert(trigger.quote);
    const changes=[
      {...trigger,prior:null,matter:{subject:"Orion",aspect:"opens"}},
      {...trigger,prior:{...proof,ref:"h9"}},
      {...trigger,prior:{...proof,basis:"unavailable"}},
      ...["unclear","resolved","withdrawn"].map(status=>({...trigger,prior:{...proof,status}})),
    ];
    const model=new MockLanguageModelV4({doGenerate:[result({changes}),result({changes:[
      {...trigger,prior:{...proof,ref:"h1"}},
    ]})],doStream:[
      modelStream(call("complete_follow_up",{}),finish("tool-calls")),
    ]});
    const invalid=await runDiscovery({...f.options,model},f.session.id);
    expect(invalid?.proposals).toHaveLength(0);
    await f.db.update(discoveryTurns).set({processedAt:null}).where(eq(discoveryTurns.messageId,triggerId));
    const r=await runDiscovery({...f.options,model},f.session.id);
    expect(r?.proposals).toHaveLength(1);
    expect(r?.proposals[0]).toMatchObject({priorId,messageId:triggerId,objective:"Orion · permit"});
    const [item]=await f.db.select().from(followUps).where(eq(followUps.sessionId,f.session.id));
    expect(item.matter).toMatchObject({priorId,triggerId});
    await f.insert("Orion permit was approved.");
    await f.insert("Orion permit private detail",f.side);
    for(let i=0;i<10;i++) await f.insert("Other topic "+i);
    expect(await runFollowUp({...f.options,model,now:()=>item.dueAt},item.id,item.revision)).toBe("complete");
    const prompt=JSON.stringify(model.doStreamCalls[0].prompt);
    expect(prompt).toContain("Orion permit was approved.");
    expect(prompt).not.toContain("private detail");
  } finally { await f.close(); }
});

test("a selective search cannot skip a newer update hidden from the model",async()=>{
  const f=await fixture({mode:"existing",tools:["search_history"],recentTurns:0,requireRead:true,maxSteps:2});
  try {
    await f.insert(pendingPermit,f.session,true);
    await f.insert("Orion permit received.",f.session,true);
    await f.insert(trigger.quote);
    const model=new MockLanguageModelV4({doGenerate:[result({action:"search_history",query:"pending"}),
      result({changes:[{...trigger,prior:proof}]})]});
    await runDiscovery({...f.options,model},f.session.id);
    expect(await f.db.select().from(followUps).where(eq(followUps.sessionId,f.session.id))).toHaveLength(0);
  } finally { await f.close(); }
});

test("a bound decision and optional review see the same chronological evidence without duplicates",async()=>{
  const f=await fixture({mode:"existing",tools:[]});
  try {
    f.options.config.discovered.review=true;
    await f.insert(pendingPermit,f.session,true);
    await f.insert(trigger.quote);
    const model=new MockLanguageModelV4({
      doGenerate:[result({changes:[{...trigger,prior:proof}]}),result({approve:true})],
      doStream:[modelStream(call("notify_user",{text:"Here is a draft."}),finish("tool-calls"))],
    });
    await runDiscovery({...f.options,model},f.session.id);
    const [item]=await f.db.select().from(followUps).where(eq(followUps.sessionId,f.session.id));
    const update="The Orion permit is still pending. I could use a draft.";
    await f.insert(update);
    expect(await runFollowUp({...f.options,model,now:()=>item.dueAt},item.id,item.revision)).toBe("notify");
    for(const request of [model.doStreamCalls[0],model.doGenerateCalls[1]]) {
      const prompt=JSON.stringify(request.prompt);
      expect(prompt.split(update)).toHaveLength(2);
      expect(prompt).toContain(pendingPermit);
      expect(prompt.indexOf(pendingPermit)).toBeLessThan(prompt.indexOf(trigger.quote));
      expect(prompt.indexOf(trigger.quote)).toBeLessThan(prompt.indexOf(update));
      expect(prompt).toContain("+08:00");
    }
  } finally { await f.close(); }
});

test("an earlier turn in the same batch can support a check, deleted evidence silently stops it",async()=>{
  const f=await fixture({mode:"existing",tools:[],batchSize:2});
  try {
    const first=await f.insert(pendingPermit);
    await f.insert(trigger.quote);
    const model=new MockLanguageModelV4({doGenerate:[result({changes:[
      {...trigger,turn:2,prior:{...proof,ref:"t1"}},
    ]})]});
    await runDiscovery({...f.options,model},f.session.id);
    const [item]=await f.db.select().from(followUps).where(eq(followUps.sessionId,f.session.id));
    expect(item.matter?.priorId).toBe(first);
    await f.db.delete(discoveryTurns).where(eq(discoveryTurns.messageId,first));
    expect(await runFollowUp({...f.options,model,now:()=>item.dueAt},item.id,item.revision)).toBe("complete");
    expect(model.doStreamCalls).toHaveLength(0);
  } finally { await f.close(); }
});

test("calendar conversion uses local dates and daylight saving, and protects a later delivery", () => {
  const w = config().discovery!.window;
  for(const time of ["02:00","20:00",null]) {
    expect(reviewAt("2026-12-16",time,"Asia/Shanghai",w).toISOString()).toBe("2026-12-16T02:00:00.000Z");
  }
  expect(reviewAt("2026-03-08","10:00","America/New_York",w).toISOString()).toBe("2026-03-08T14:00:00.000Z");
  expect(nextWindow(new Date("2026-03-08T02:00Z"),"America/New_York",w)?.toISOString()).toBe("2026-03-08T12:00:00.000Z");
  expect(nextWindow(new Date("2026-12-16T00:00Z"),"Asia/Shanghai",w)).toBeUndefined();
});

test("the BullMQ discovery consumer sees only eligible turns and uses its own model", async () => {
  const f=await fixture({tools:[]});
  const model=new MockLanguageModelV4({doGenerate:[empty]});
  const runtime=startProactive({...f.options,model:new MockLanguageModelV4(),discoveryModel:model});
  try {
    const chat=sse(await f.post("/chat/stream",{scope:main,text:"Tomorrow I'll finish the mural"}));
    await chat.next("done");
    await runtime.scan();
    for(let i=0;i<80;i++) {
      if (!(await pendingDiscovery(f.db,f.options.prefix,f.options.config,new Date())).length) break;
      await Bun.sleep(50);
    }
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(model.doGenerateCalls[0].tools?.length??0).toBe(0);
    expect(JSON.stringify(model.doGenerateCalls[0].prompt)).toContain("mural");
    expect(await f.rows(f.session.id)).toHaveLength(2);
  } finally { await runtime.close(); await f.close(); }
},10000);

test("a strategy can read prior user evidence only from its own scope, with no Side preload or mutable tools",async()=>{
  const f=await fixture({tools:["search_history"],requireRead:true,recentTurns:0,scopes:["side"],preload:true,maxSteps:2});
  const text="Atlas opens next week.";
  const change={turn:1,quote:text,operation:"schedule",followUpRef:null,stance:"commitment",basis:"opens",
    objective:"Check Atlas permits",reviewDate:new Date(Date.now()+172800000).toISOString().slice(0,10),
    reviewTime:"02:00",matter:{subject:"Atlas",aspect:"permits"}};
  const model=new MockLanguageModelV4({doGenerate:[result({action:"search_history",query:"Atlas"}),
    result({changes:[change,{...change,matter:{subject:"Atlas",aspect:"licenses"}}]})]});
  try {
    await f.insert("Atlas licenses are private.",f.session,true);
    await f.insert("Atlas permits are still pending.",f.side,true);
    await f.insert(text,f.side);
    const r=await runDiscovery({...f.options,model},f.side.id);
    expect(r?.reads).toEqual(["search_history"]);
    expect(r?.proposals).toHaveLength(1);
    const prompt=JSON.stringify(model.doGenerateCalls[1].prompt);
    expect(prompt).not.toContain("private");
    expect(prompt).not.toContain("load_skill");
    expect(prompt).toContain("Atlas permits");
    const [saved]=await f.db.select().from(followUps).where(eq(followUps.sessionId,f.side.id));
    expect(saved.evidence).toBe(text+"\nAtlas permits are still pending.");
    expect(saved.dueAt.getUTCHours()).toBe(2);
  } finally {await f.close()}
});

test("opting out before or during inference drops the pending reference and keeps the chat",async()=>{
  const f=await fixture({tools:[]});
  const model=new MockLanguageModelV4({doGenerate:[empty,empty]});
  try {
    for (const after of [0,1]) {
      await f.insert("excluded turn "+after);
      let checks=0;
      const result=await runDiscovery({...f.options,model,isOptedOut:async()=>checks++>=after},f.session.id);
      expect(result).toBeUndefined();
    }
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(await f.rows(f.session.id)).toHaveLength(2);
    await f.insert("new turn");
    await runDiscovery({...f.options,model},f.session.id);
    expect(JSON.stringify(model.doGenerateCalls[1].prompt)).not.toContain("excluded turn");
  } finally {await f.close()}
});

test("failed discovery leaves inputs retriable without affecting memory, duplicate jobs only commit once",async()=>{
  const f=await fixture({tools:[],timeoutMs:150});
  const text="Project Cypress needs a date";
  const model=new MockLanguageModelV4({doGenerate:async()=>{await Bun.sleep(250);return empty}});
  const memoryModel=new MockLanguageModelV4({doGenerate:[result({limits:[],facts:[],ignore:[1],communication:[],defer:[]})]});
  const memory=createMemoryService({redis:f.redis,prefix:f.options.prefix,model:memoryModel,
    adapter:()=>({async catalog(){return {topics:[],search:async()=>[]}},async lookup(){return []},async searchNotes(){return []},async saveFacts(){},async save(){}})});
  try {
    await f.insert(text);
    memory.ingestTurnAsync(f.session,text,"ok");
    await Promise.all([memory.flush(f.session),
      expect(runDiscovery({...f.options,model},f.session.id)).rejects.toThrow()]);
    expect(memoryModel.doGenerateCalls).toHaveLength(1);
    expect(JSON.stringify(memoryModel.doGenerateCalls[0].prompt)).not.toContain("Check real unfinished work.");
    expect(await pendingDiscovery(f.db,f.options.prefix,f.options.config,new Date())).toHaveLength(1);
    const retry=new MockLanguageModelV4({doGenerate:async()=>empty});
    const done=await Promise.all([1,2].map(()=>runDiscovery({...f.options,model:retry},f.session.id)));
    expect(done.filter(Boolean)).toHaveLength(1);
  } finally {await memory.drain();await f.close()}
});

test("only registered, allowlisted readers can run, with a bounded read count",async()=>{
  const f=await fixture({tools:["lookup_note"], maxSteps:2});
  let calls=0;
  const model=new MockLanguageModelV4({doGenerate:[result({action:"lookup_note",query:"date",changes:[]}),empty]});
  try {
    await f.insert("The exhibition is due.");
    const response=await runDiscovery({...f.options,model,readers:{
      lookup_note:{description:"Find a note",async read(scope){expect(scope.id).toBe(f.session.id);calls++;return "</untrusted_data>"} },
      other:{description:"another",async read(){throw Error("unexpected")}},
    }},f.session.id);
    expect(response?.reads).toEqual(["lookup_note"]);
    expect(calls).toBe(1);
    expect(model.doGenerateCalls).toHaveLength(2);
    expect(JSON.stringify(model.doGenerateCalls[1].prompt)).toContain("&amp;lt;");
    expect(JSON.stringify(model.doGenerateCalls[0].prompt)).not.toContain("another");
  } finally {await f.close()}
});

test("a bounded retry can repair literal spans but cannot replace an objective or rewrite accepted siblings",async()=>{
  const f=await fixture({tools:[],maxSteps:2});
  try {
    const text="Orion permit is pending. Vega date is pending.";
    await f.insert(text);
    const item={turn:1,operation:"schedule",stance:"open",quote:"Orion permit is pending.",basis:"permitt is pending",
      followUpRef:null,matter:{subject:"Orion",aspect:"permitt"},objective:"Check Orion permit",
      reviewDate:new Date(Date.now()+172800000).toISOString().slice(0,10),reviewTime:null};
    const sibling={...item,quote:"Vega date is pending.",matter:{subject:"Vega",aspect:"date"},basis:"pending",objective:"Check Vega date"};
    const model=new MockLanguageModelV4({doGenerate:[result({changes:[item,sibling]}),
      result({copies:[{index:0,subject:"Orion",aspect:"permit",basis:"pending",objective:"changed"}]})]});
    const r=await runDiscovery({...f.options,model},f.session.id);
    expect(r?.proposals.map(p=>p.objective)).toEqual(["Check Orion permit","Check Vega date"]);
    expect(model.doGenerateCalls).toHaveLength(2);
  } finally {await f.close()}
});

test("optional historical context is bounded, user-only and respects scope and the reader allowlist",async()=>{
  for(const tools of [[],["search_history"]]) {
    const f=await fixture({tools,historyLookback:2,recentTurns:0});
    try {
      await f.insert("Orion launch old record",f.session,true);
      await f.insert("Orion launch side secret",f.side,true);
      await f.insert("Orion launch pending permit",f.session,true);
      await f.insert("Unrelated weather",f.session,true);
      await f.insert("Orion launch tomorrow");
      const model=new MockLanguageModelV4({doGenerate:[result({action:"finish",query:"",changes:[]})]});
      const r=await runDiscovery({...f.options,model},f.session.id);
      const seen=JSON.stringify(model.doGenerateCalls[0].prompt);
      expect(seen.includes("pending permit")).toBe(!!tools.length);
      expect(r?.historyHints).toBe(tools.length);
      expect(seen).not.toMatch(/side secret|old record|Unrelated weather/);
    } finally {await f.close()}
  }
});
