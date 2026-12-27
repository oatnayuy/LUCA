import {expect,test} from "bun:test";
import {script} from "./memoryPagesFixture";
import {extractFacts} from "../memory/topics";
const user="我独自在图书馆做研究时选了安静的隔间。";
const t={scopeType:"side" as const,user,assistant:"",id:crypto.randomUUID(),sessionId:crypto.randomUUID(),timestamp:new Date().toISOString(),explicit:false};
const plan=(text:string)=>({facts:[{turn:1,text,entities:[]}],communication:[],defer:[],ignore:[],limits:[],facets:[
 {turn:1,subject:"self",quote:user,basis:text,kind:"choice",code:"quiet",domain:"study",company:"solo",period:"any",object:"",value:""}]});
test("Shared extraction requires Side paraphrase, keeps approved content, drops private transcripts",async()=>{
 const short="用户一个人查资料时选安静隔间。";
 const model=script(plan(short),plan(user));
 const accepted=await extractFacts(model,[t],[],0,true);
 expect(accepted.facts).toHaveLength(1);
 expect(accepted.facts![0].text).toEqual(short);
 expect(JSON.parse(accepted.facts![0].facet!)).toMatchObject({origin:"side",kind:"choice",company:"solo"});
 expect(accepted.facts![0].facet).not.toContain(user);
 const duplicate=await extractFacts(model,[t],[],0,true);
 expect(duplicate.facts).toBeEmpty();
 const system=model.doGenerateCalls[0].prompt.filter(m=>m.role==="system");
 expect(JSON.stringify(system)).toMatch(/paraphrase side/i);
});
