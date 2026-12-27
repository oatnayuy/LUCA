import { z } from "zod";
import { digest } from "./pages/ownership";
import { day, type Fact } from "./pages/admission";
import { company, domain, period, dimension, rules } from "./review/signals";

// Qualifiers of one ordinary HS fact. No model-generated instructions.
const fields = z.strictObject({
  kind:z.enum(["default","replace","withdraw","choice","attribute","update"]),
  code:z.enum(["economy","convenience","comfort","quiet","lively","light","bold","early","late","transit","cycling",
    "stepwise","accessible","examples","principles","place","time","quantity","name"]),
  domain,company,period,object:z.string(),value:z.string()
});
export const facetInput=fields.extend({subject:z.enum(["self","project","other","sensitive","uncertain"]),turn:z.int().positive(),basis:z.string(),quote:z.string()});
const schema=fields.extend({origin:z.enum(["main","side"])});
export type Facet=z.infer<typeof schema>;
export function parseFacet(text?:string) {
  if(text)try{return schema.safeParse(JSON.parse(text)).data;}catch{return;}
}
export const facetsGuide=[
  "facets: optional evidence on retained facts only; [] if none. basis = emitted fact.text. Only quote is a literal source span including conditions. Never copy the source into a Side fact to match quote.",
  "default/replace/withdraw = Main speaker's enduring preference or revision. choice = one observed, completed personal decision. Record each when its tradeoff is explicit, even if it proves no enduring preference. Never classify a request as a decision.",
  "economy cost, convenience time, comfort ease, quiet/lively environment, light/bold food, accessible reading layout. Use the activity domain, participants and habitual period (any if unrestricted). Empty object and value for these.",
  "attribute/update: a public, non-person project or recurring event and its place, time, quantity or name. update requires explicit supersession. Use the exact entity name and identity qualifiers as object, excluding the changed property. Copy its value verbatim. Use subject project. For behavior use self only. For standing preferences and revisions quote the complete sentence including the first-person subject even if it precedes a comma. For project updates the quote must include both the qualified object and new value.",
  "Omit private, sensitive, health, quoted, hypothetical, third-party or exceptional cases, instructions, ambiguous identity and conditions that cannot fit."
].join(" ");

export const attribute=(code:Facet["code"])=>code==="place" || code==="time" || code==="quantity" || code==="name";
export function address(f:Facet) {
  return attribute(f.code)?digest([f.code,f.object]):dimension(f.code as keyof typeof rules,f);
}
export const bind=(f:Fact)=>digest([f.id,f.document_id,f.metadata.message_id,f.metadata.session_id,f.text,f.mentioned_at,f.metadata.facet]);
const time=(f:Fact)=>Date.parse(f.mentioned_at);
export const field=(f:Fact)=>parseFacet(f.metadata.facet);
export const meaning=(f:Facet)=>attribute(f.code)?f.value:rules[f.code as keyof typeof rules][1];

// Persist references only. Reconstruct the value from current, admitted rows on every use.
export function resolveGroups(rows:Fact[],groups:number[][]) {
  const seen=new Set<string>();
  return groups.flatMap(group=>{
    const cited=[...new Set(group)].map(i=>rows[i-1]);
    if(cited.length<2 || cited.some(f=>!f||!field(f)||!(time(f)>Date.now()-30*day && time(f)<=Date.now()+60000)))return [];
    const sources=new Set(cited.map(f=>f.metadata.message_id));
    if(sources.size!==cited.length || new Set(cited.map(f=>f.metadata.session_id)).size<2 ||
       new Set(cited.map(f=>Math.floor(time(f)/day))).size<2 ||
       new Set(cited.map(f=>f.text.normalize("NFKC").replace(/[\s\p{P}]/gu,""))).size<2)return [];
    const ordered=cited.sort((a,b)=>time(b)-time(a));
    const current=field(ordered[0])!, key=address(current);
    if(seen.has(key) || !ordered.some(f=>field(f)!.origin==="main") || ordered.some(f=>address(field(f)!)!==key))return [];
    const all=rows.filter(r=>field(r)&&address(field(r)!)===key);
    if(attribute(current.code)) {
      if(current.kind!=="update" || current.origin!=="main" || !current.object || !current.value ||
         !ordered.slice(1).some(r=>field(r)!.value!==current.value && time(r)<time(ordered[0])) ||
         all.some(r=>r!==ordered[0] && time(r)>=time(ordered[0])))return [];
    } else if(current.kind!=="choice" || all.some(r=>field(r)!.kind!=="choice" || field(r)!.code!==current.code)) return [];
    seen.add(key);
    return [ordered];
  }).slice(0,4);
}
