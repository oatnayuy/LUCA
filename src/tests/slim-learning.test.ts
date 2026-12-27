import { expect, test } from "bun:test";
import { signals } from "../memory/review/signals";
import { audit, immediate, type Witness } from "../memory/review/evidence";
import { fact } from "./memoryPagesFixture";
const uid=()=>crypto.randomUUID();
const t={id:uid(),sessionId:uid(),timestamp:new Date().toISOString(),user:"我习惯早起。",scopeType:"main" as const,assistant:"",explicit:false};
test("No independent legacy approval or new technical setting",()=>{
  const p={ignored:[],groups:[],facts:[{source:t,text:t.user,entities:[]}],learning:[],deferred:[],candidates:[]};
  expect(signals([t],p)).toBeEmpty();
  const x={...t,user:"我要求修改预约后总是核对结果"};
  expect(signals([x],{...p,facts:[{source:x,text:x.user,entities:[]}],learning:[{
    subject:"self",mode:"prefer",duration:"lasting",domain:"reminders",company:"any",code:"reconcile",turn:1,span:x.user,basis:x.user,kind:"explicit"
  }]})).toBeEmpty();
});
const witness=(outcome:"light"|"bold",kind:"explicit"|"inferred"):Witness=>{
  const row={...fact(outcome,1),type:"world" as const,metadata:{session_id:uid(),message_id:uid()},mentioned_at:t.timestamp};
  return {row,basis:row,item:{type:"declaration",kind,origin:"main",mode:"prefer",outcome,scope:{domain:"dining",company:"solo"}}};
};
test("Do not propose an active declaration or elevate a technical error",()=>{
  const a=witness("bold","explicit");
  expect(audit([a],[{code:"bold",support:[1],against:[]}])).toBeEmpty();
  expect(immediate([{...a,backend:"ready",item:{type:"reminder",id:uid(),outcome:"not_changed",revision:2}}])).toBeEmpty();
});
test("Contradictory observations cannot share a single active setting",()=>{
  const a=witness("light","inferred"), b=witness("bold","inferred");
  expect(immediate([a,b])).toHaveLength(1);
  expect(immediate([a,b])[0]?.status).toBe("conflict");
  expect(audit([a,witness("light","inferred"),b],[{code:"light",support:[1,2],against:[]}])[0]?.status).toBe("conflict");
});
