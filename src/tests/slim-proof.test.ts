import { expect,test } from "bun:test";
import { screen, affectedScopes, dimension, signals } from "../memory/review/signals";
const sample=(user:string)=>({id:crypto.randomUUID(),sessionId:crypto.randomUUID(),timestamp:new Date().toISOString(),assistant:"",explicit:false,scopeType:"main" as const,user});
test("Literal evidence fast path, uncertain scope goes to review, unsafe reports never activate",()=>{
 for(const [text,commitment] of [["同伴一起就餐时我一贯偏爱清淡","一贯"],["我跟同伴吃饭向来喜欢口味温和","向来"]]){
  const t=sample(text);
  const c={span:text,turn:1,commitment,binding:"同伴",company:"group",code:"light",domain:"dining",subject:"self",duration:"lasting",mode:"prefer",kind:"explicit",basis:text,period:"any"} as const;
  expect(screen(t,c,text)).toBe("direct");
  expect(screen(t,{...c,mode:"replace"},text)).toBe("direct");
  expect(screen(t,{...c,binding:"不相干"},text)).toBe("review");
  expect(screen(t,{...c,commitment:""},text)).toBe("review");
  expect(screen(t,{...c,subject:"other"},text)).toBe("unsafe");
  expect(screen(t,{...c,kind:"sensitive"},text)).toBe("unsafe");
  expect(screen(t,{...c,duration:"once"},text)).toBe("temporary");
  expect(screen(t,{...c,kind:"inferred"},text)).toBe("review");
  expect(screen({...t,scopeType:"side"},c,text)).toBe("review");
  expect(screen({...t,truncated:true},c,text)).toBe("restricted");
  expect(screen({...t,noPage:true},c,text)).toBe("restricted");
  for(const pre of ["假如","这次","她说","转述","禁止保存"]) expect(screen(sample(pre+text),c,text)).toBe("unsafe");
  const receipts=signals([t],{learning:[c],facts:[{text,source:t,entities:[]}],groups:[],candidates:[],deferred:[],ignored:[]});
  expect(affectedScopes(receipts,{})).toEqual([dimension("light",c)]);
  expect(affectedScopes(receipts,{})).not.toContain(dimension("light",{...c,company:"solo"}));
 }
});
