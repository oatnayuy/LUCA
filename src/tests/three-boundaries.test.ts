import {expect,test} from "bun:test";
import {script} from "./memoryPagesFixture";
import {extractFacts} from "../memory/topics";
import * as runtime from "../memory/review/runtime";
import {separateCorrection} from "../memory/forget";
const turn = (user:string) => ({user,id:crypto.randomUUID(),sessionId:crypto.randomUUID(),scopeType:"main" as const,timestamp:new Date().toISOString(),assistant:"",explicit:false});
const claim = "今后独自工作选清静的环境";
async function candidate(user:string, quote:string, safe=true,side=false,edit:Partial<Record<string,string>>={}) {
  const fact={turn:1,text:user,entities:[]};
  const model=script({facts:[fact],communication:[],limits:[],ignore:[],defer:[],facets:[
    {quote,basis:user,turn:1,kind:"replace",domain:"work",period:"any",company:"solo",subject:"self",code:"quiet",object:"",value:""}
  ]},{safe,subject:"self",act:"standing",domain:"work",period:"any",company:"solo",code:"quiet",...edit});
  const t=turn(user);
  return (await extractFacts(model,[side?{...t,scopeType:"side"}:t],[],0,true)).facts?.[0]?.facet;
}
test("Only a unique verbatim, verified self-revision can recover the omitted speaker",async()=>{
  const user="我换个习惯，"+claim+"。";
  expect(await candidate(user,claim)).toBeDefined();
  expect(await candidate(user,claim,false)).toBeUndefined();
  for(const edit of [{subject:"other"},{act:"reject"},{company:"family"},{domain:"study"},{period:"morning"},{code:"lively"}])
    expect(await candidate(user,claim,true,false,edit)).toBeUndefined();
  expect(await candidate(user,claim+"啊")).toBeUndefined();
  expect(await candidate(user,claim,true,true)).toBeUndefined();
  for (const u of ["我同事说，"+claim,"如果我说，"+claim,"我并非"+claim,"我这次临时决定，"+claim,"我想想，"+claim+"？","我转述“"+claim+"”"])
    expect(await candidate(u,claim,false)).toBeUndefined();
});
test("Scope is checked before rendering for direct and derived preferences",()=>{
  const select=runtime.inScope;
  const scope={domain:"study",company:"solo",period:"evening"} as const;
  const scene={domain:"study",company:"solo",periods:["evening"],operation:"task",override:false} as const;
  const s={...scene,periods:[...scene.periods]};
  expect(select(scope,s)).toBe(true);
  for(const mismatch of [{company:"family" as const},{domain:"work" as const},{company:null},{override:true},{periods:[]}])
    expect(select(scope,{...s,...mismatch})).toBe(false);
  expect(select(scope)).toBe(false);
});
test("An audited replacement may refer to a verified surviving object but not to erased data",async()=>{
  const message="纠正一下，改在南门集合；报名费别再记也别说。";
  const p={correction:"改在南门集合",permission:"纠正一下",independent:true,subject:"读书会"};
  const project=(subject:string,safe:boolean)=>separateCorrection(script({...p,subject},{safe}),AbortSignal.timeout(2000),message,["报名费九元"],["读书会北门集合"]);
  expect(await project("读书会",true)).toContain("读书会");
  expect(await project("另一个组织",true)).toBe("");
  expect(await project("读书会",false)).toBe("");
});
