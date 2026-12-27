import { expect, test } from "bun:test";
import * as evidence from "../memory/review/evidence";
import { commandPattern, applies } from "../memory/review/runtime";
import { signals } from "../memory/review/signals";
import { fact } from "./memoryPagesFixture";

const id=()=>crypto.randomUUID();
const scope={domain:"work",company:"solo"} as const;
function direct(outcome="quiet", mode="prefer", kind="explicit", age=0, room=id()) {
 const row={...fact(outcome,1),type:"world" as const,metadata:{session_id:room,message_id:id()},mentioned_at:new Date(Date.now()-age).toISOString()};
 return {row,item:{type:"declaration",outcome,scope,mode,kind},basis:row} as evidence.Witness;
}
const run=(...rows:evidence.Witness[])=>evidence.immediate(rows);
test("An explicit work preference works before reflection. A replacement excludes the previous value",()=>{
 const a=direct("quiet","prefer","explicit",500), b=direct("lively","replace");
 expect(run(a)[0]?.status).toBe("active");
 expect(run(a,b).map(e=>e.code)).toEqual(["lively"]);
 expect(run(b,a).map(e=>e.code)).toEqual(["lively"]);
 expect(run(a,direct("quiet","deny"))).toBeEmpty();
 expect(run(direct("quiet","prefer","explicit",31*86400000))).toBeEmpty();
});
test("One observation or duplicate is insufficient and a different scene never inherits it",()=>{
 const a=direct("quiet","prefer","inferred"), b=direct("quiet","prefer","inferred");
 expect(run(a)[0]?.status).toBe("observing");
 const prop={code:"quiet" as const,support:[1,2],against:[]};
 expect(evidence.audit([a,a],[prop])[0]?.status).not.toBe("active");
 expect(evidence.audit([a,b],[prop])[0]?.status).toBe("active");
 expect(applies(run(direct())[0],{...scope,company:"group",override:false,operation:"other"})).toBeFalse();
});
test("A real operation receipt gives narrow guidance, never authority",()=>{
 const w=direct();w.item={type:"reminder",id:id(),revision:0,outcome:"scheduled"};
 expect(run(w)).toBeEmpty();
 w.backend="failed:"+new Date().toISOString();
 expect(run(w)[0]?.code).toBe("delivery");
 w.backend="delivered:"+new Date().toISOString();
 expect(run(w)).toBeEmpty();
 expect(commandPattern.test("查看学习记录")).toBeTrue();
 expect(commandPattern.test("禁止学习 abcdef1234567890")).toBeTrue();
});
test("Untrusted room, ungrounded or sensitive proposals cannot become direct settings",()=>{
 const t={id:id(),sessionId:id(),user:"独自办公时我一直喜欢清静的地方",timestamp:new Date().toISOString(),scopeType:"main",assistant:""};
 const c={...scope,turn:1,span:t.user,code:"quiet",subject:"self",duration:"lasting",mode:"prefer",kind:"explicit",basis:t.user};
 const plan=(edit:object,side=false)=>signals([{...t,scopeType:side?"side":"main"} as any],{facts:[{source:t,text:t.user}],learning:[{...c,...edit}],deferred:[]} as any);
 expect(plan({kind:"sensitive"})).toBeEmpty();
 expect(plan({basis:"other"})).toBeEmpty();
 expect(plan({},true).some(r=>JSON.parse(r.content).kind==="explicit")).toBeFalse();
});
