import { dialogue, matters } from "./dream-season";
import type { Change,Fact } from "../../src/memory/dreaming/types";
import { budget,pricesSchema } from "./metrics";

type ArmLog={phase:string;kind:string;model:string;input?:number;output?:number;cached?:number};
type Window={n:number; mode:string; facts:number; afterFacts:number; runs:{runs:string[];edits:number;pages:number}[]};
type Run={id:string;status:string;undo:Change[]};

// Reconstruct assignment before a pass from the single trial's own inverse log.
// Do not apply undo to the running store. This only measures structural changes.
export function rewind(facts:Fact[], event:Window, runs:Run[]) {
  let restored=facts.map(f=>({...f}));
  const ids=event.runs.flatMap(r=>r.runs).reverse();
  for(const id of ids){
    const run=runs.find(r=>r.id===id);
    if(run?.status!=="done")throw Error("Missing completed pass");
    for(const undo of run.undo){
      if(undo.kind!=="move")continue;
      if(undo.to.startsWith("withdrawn:"))restored=restored.filter(f=>f.document!==undo.document);
      else for(const f of restored.filter(f=>f.document===undo.document))f.topic=undo.to;
    }
  }
  if(restored.length!==event.facts||facts.length!==event.afterFacts)throw Error("Could not recover pre-dream count");
  return restored;
}
export function topology(facts:Fact[], ids:string[], end:number) {
  const assignments=matters.map(()=>new Set<string>());
  const membership=new Map<string,Set<number>>();
  const represented=new Set<number>();
  const noise=new Set<number>();
  const active=new Set(dialogue.slice(0,end).flatMap(t=>t.subject===undefined?[]:[t.subject]));
  for(const f of facts){
    const i=ids.indexOf(f.source);
    if(i<0||i>=end)throw Error("Unrecognized or future evidence");
    const subject=dialogue[i].subject;
    if(subject===undefined){noise.add(i);continue}
    represented.add(i);
    assignments[subject].add(f.topic);
    if(!membership.has(f.topic))membership.set(f.topic,new Set());
    membership.get(f.topic)!.add(subject);
  }
  const clean=[...active].filter(i=>assignments[i].size===1&&membership.get([...assignments[i]][0])?.size===1);
  return {active:active.size,clean,mixedPages:[...membership.values()].filter(s=>s.size>1).length,
    split:[...active].filter(i=>assignments[i].size>1),missing:[...active].filter(i=>!assignments[i].size),
    noise:noise.size,retained:represented.size};
}
export function tokenCost(calls:ArmLog[]) {
  const prices=pricesSchema.parse(JSON.parse(process.env.EVAL_PRICES_JSON||"{}"));
  const all=new Set(calls.map(c=>c.model));
  const measured=calls.filter(c=>c.input!=null&&c.output!=null);
  const sums=[...all].map(m=>budget(measured.filter(r=>r.model===m).map(r=>({...r,cached:r.cached??0})),m,prices,[1,0.2,4]));
  return {tokens:sums.reduce((s,v)=>s+(v.tokens??0),0),rmb:sums.reduce((s,v)=>s+(v.cost??0),0),
    missing:calls.length-measured.length,count:calls.length,example:sums.some(v=>v.example),unreported:measured.filter(c=>c.cached==null).length};
}
export type Pair={onlyBefore:number;onlyAfter:number;both:number;neither:number;delta:number;p:number};
// Two-sided exact paired sign test on the discordant questions only.
export function compare(before:boolean[],after:boolean[]):Pair{
  if(before.length!==after.length||!before.length)throw Error("Expected matched questions");
  const onlyBefore=before.filter((v,i)=>v&&!after[i]).length;
  const onlyAfter=after.filter((v,i)=>v&&!before[i]).length;
  const both=before.filter((v,i)=>v&&after[i]).length;
  const n=onlyBefore+onlyAfter;
  let term=2**(-n),total=term;
  for(let i=1;i<=Math.min(onlyBefore,onlyAfter);i++) {
    term*= (n-i+1)/i;total+=term;
  }
  return {onlyBefore,onlyAfter,both,neither:before.length-both-n,delta:(onlyAfter-onlyBefore)/before.length,p:Math.min(1,2*total)};
}
