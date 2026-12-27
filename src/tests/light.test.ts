import {test,expect} from "bun:test";
import {resolveGroups, parseFacet, type Facet} from "../memory/grounding";
import {fact} from "./memoryPagesFixture";
import {admissions} from "../memory/pages/admission";

const x:Facet={kind:"choice",code:"quiet",domain:"work",company:"solo",period:"any",object:"",value:"",origin:"main"};
function create(n:number,edit:Partial<Facet>={}) {
 const text="办公区"+n;
 return {...fact(text,n),id:crypto.randomUUID(),type:"world" as const,mentioned_at:new Date(Date.now()-n*86400000).toISOString(),
   metadata:{message_id:crypto.randomUUID(),session_id:crypto.randomUUID(),facet:JSON.stringify({...x,...edit})}};
}
test("Only different dates, rooms and decisions support personal regularities",()=>{
 const a=create(1), b=create(2,{origin:"side"});
 const check=(rows:typeof a[])=>resolveGroups(rows,[[1,2]]).length;
 expect(check([a,b])).toBe(1);
 expect(check([a,a])).toBe(0);
 expect(check([a,{...b,metadata:{...b.metadata,session_id:a.metadata.session_id}}])).toBe(0);
 expect(check([a,{...b,mentioned_at:a.mentioned_at}])).toBe(0);
 expect(check([a,create(2,{company:"family"})])).toBe(0);
 expect(check([a,b,create(3,{code:"lively"})])).toBe(0);
 expect(check([a,b,create(0,{kind:"replace"})])).toBe(0);
 expect(check([create(1,{origin:"side"}),b])).toBe(0);
 expect(check([a,create(31)])).toBe(0);
 expect(resolveGroups([a,b],[[1,2],[2,1]])).toHaveLength(1);
});
test("Updates require exact object and later verified replacement, never a namesake",()=>{
 const a=create(5,{object:"社团甲",kind:"attribute",value:"东厅",code:"place"});
 const newer=(object:string)=>create(1,{object,kind:"update",value:"北厅",code:"place"});
 expect(resolveGroups([a,newer("社团甲")],[[1,2]])).toHaveLength(1);
 expect(resolveGroups([a,newer("社团乙")],[[1,2]])).toBeEmpty();
 expect(resolveGroups([a,newer("社团甲")],[[1,7]])).toBeEmpty();
 expect(resolveGroups([a,newer("社团甲")],[[1]])).toBeEmpty();
});
test("Metadata substitution cannot reuse a committed admission",()=>{
 const t={id:crypto.randomUUID(),sessionId:crypto.randomUUID(),timestamp:new Date().toISOString(),user:"甲",assistant:"",explicit:false};
 const get=(f:Facet)=>admissions([t],{facts:[{source:t,text:t.user,entities:[],facet:JSON.stringify(f)}],candidates:[],groups:[],ignored:[],deferred:[]});
 expect(get(x)).not.toEqual(get({...x,company:"any"}));
 expect(parseFacet("not json")).toBeUndefined();
});
