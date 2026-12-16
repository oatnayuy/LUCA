// Restore a frozen, synthetic season. Never rerun online topic assignment between arms.
import assert from "node:assert/strict";
import { untrusted } from "../src/context/untrusted";
import { dreamSources, sessions, messages } from "../src/db/schema";
import { publicMemory } from "../src/memory/evidence";
import { runMemoryDream } from "../src/memory/dreaming/cycle";
import { propose } from "../src/memory/dreaming/plan";
import { topology } from "./agent-eval/season-measures";
import { topicBank } from "../src/memory/hindsight/store";
import type { Fact } from "../src/memory/dreaming/types";
import type { Topic } from "../src/memory/topics";
import { dialogue } from "./agent-eval/dream-season";
import { arm,base,config,env,partition,scope,save,log,close,db,native,segment,meter,read,dir,hs,redis,prefix,models,track,adapter } from "./agent-eval/season-runtime";

const source = process.argv[4];
const original = (name: string) => Bun.file(source + "/" + name + ".json").json();
const url = env.HINDSIGHT_BASE_URL.replace(/\/$/, "");
const seed = "hs-eval-" + base.split("abc-")[1];
const seedFile = base + "/seed.zip";
async function request(path: string, init?: RequestInit) {
  const response = await fetch(url + path, { ...init, redirect:"error", signal:AbortSignal.timeout(90_000),
    headers: { ...init?.headers, ...(env.HINDSIGHT_API_KEY && {Authorization:"Bearer " + env.HINDSIGHT_API_KEY}) } });
  if (!response.ok) throw Error("HS " + path.split("?")[0] + " " + response.status);
  return response;
}
async function operation(path: string, body?: FormData, bank = seed) {
  const root = "/v1/default/banks/" + bank;
  const op = await (await request(root + path, { method:"POST",body })).json();
  for (let attempt=0; attempt<600; attempt++) {
    await Bun.sleep(1000);
    const state = await (await request(root+"/operations/"+op.operation_id)).json();
    if (state.status==="completed") return state.result_metadata;
    if (["failed","cancelled"].includes(state.status)) throw Error("HS transfer " + state.status + " " + (state.error_message??"").slice(0,200));
  }
  throw Error("HS transfer timeout");
}
async function seedArchive(ids: string[], topics: Topic[], facts: Fact[]) {
  assert(arm==="A" && !await Bun.file(seedFile).exists());
  const bank = topicBank(url,env.HINDSIGHT_API_KEY,seed,config.settleMs,{ ...config, order:async rows=>new Map(rows.map(r=>
    [r.id,{...r,ordinal:ids.indexOf(r.id)+1}])) });
  const existing=await bank.catalog();
  assert(!existing.topics.length,"Expected a new seed");
  for(let i=0;i<topics.length;i+=5) {
    await bank.save(topics.slice(i,i+5).map(t=>({...t,facts:facts.filter(f=>f.topic===t.id).map(f=>({
      text:f.text,entities:[],source:{id:f.source,timestamp:f.time,sessionId:scope.id},
    }))})));
    log("从冻结事实恢复主题",i+5,"/",topics.length);
  }
  await bank.maintenance!.settle();
  assert.equal((await bank.maintenance!.inspect()).facts.length,facts.length);
  const result=await operation("/transfer/export");
  const path=new URL(result.download_url,url).pathname;
  assert(path.startsWith("/v1/default/files/download/"));
  await Bun.write(seedFile,await (await request(path)).arrayBuffer());
  log("已导出测试底库");
}
async function restore(ids:string[],topics:Topic[],facts:Fact[]) {
  const notes:{id:string;body:string}[]=await original("notes");
  const archive=process.argv.find(a=>a.startsWith("--seed-from="))?.slice("--seed-from=".length) ?? base;
  assert(/^reports\/dreaming-abc-[a-f0-9-]{36}$/.test(archive));
  const seedTrial=await Bun.file(archive+"/A/trial.json").json();
  if(archive!==base) assert.equal((await Bun.file(archive+"/A/frozen.json").json()).source,source);
  if (!await Bun.file(dir+"/sources.json").exists()) {
    const next=ids.map(()=>crypto.randomUUID());
    const time=Date.UTC(2026,8,14,1);
    const rows=next.map((id,i)=>({id,sessionId:scope.id,role:"user" as const,status:"done" as const,
      content:untrusted(dialogue[i].text),createdAt:new Date(time+(dialogue[i].day-1)*86400000+(i%50)*90000)}));
    await db.transaction(async tx=>{
      await tx.insert(sessions).values({...scope,scopeId:"default",createdAt:rows[0].createdAt,updatedAt:rows.at(-1)!.createdAt});
      await tx.insert(messages).values(rows);
      await tx.insert(dreamSources).values(next.map((messageId,i)=>({partition,messageId,
        topics:[...new Set(facts.filter(f=>f.source===ids[i]).map(f=>f.topic))]})));
    });
    await save("sources",next);
  }
  const next:string[]=await read("sources");
  const remap=Object.fromEntries(ids.map((id,i)=>[id,next[i]]));
  if (!process.argv.includes("--verify")) {
    const py=Bun.spawn(["python3","-B","scripts/agent-eval/frozen-bank.py"],{stdin:"pipe",stdout:"pipe",stderr:"inherit"});
    py.stdin.write(JSON.stringify({file:archive+"/seed.zip",ids:{...remap,[seedTrial.scope.id]:scope.id},notes}));
    py.stdin.end();
    const data=await new Response(py.stdout).arrayBuffer();
    assert.equal(await py.exited,0);
    const body=new FormData();
    body.set("file",new Blob([data],{type:"application/zip"}),"season.zip");
    log("恢复独立快照");
    // Import operations run under an existing bank. A previous trial has already
    // removed its own seed, so use a disposable empty bank for the transfer.
    const bank=archive===base ? seed : "hs-eval-"+crypto.randomUUID();
    const path="/v1/default/banks/"+bank;
    if(bank!==seed)await request(path,{method:"PUT",headers:{"Content-Type":"application/json"},body:"{}"});
    try{await operation("/transfer/import?target_bank_id="+partition,body,bank)}
    finally{if(bank!==seed)await request(path,{method:"DELETE"})}
  }
  await native.settle();
  const state=await native.inspect();
  const canon=(v:unknown[])=>v.map(x=>JSON.stringify(x)).sort();
  const normalize=(items:Fact[],s:string[])=>canon(items.map(f=>[s.indexOf(f.source),f.topic,f.text,Date.parse(f.time)]));
  assert.deepEqual(normalize(state.facts,next),normalize(facts,ids));
  assert.deepEqual(canon(state.topics),canon(topics));
  const {roots}=await hs("/pages/tree");
  for(const note of notes){
    const page=roots.find((n:{tags:string[]})=>n.tags.includes(note.id));
    assert.equal(publicMemory((await hs("/pages/"+page.id)).body),note.body);
  }
  await save("initial",state);
  await save("frozen",{source,turns:ids.length,facts:facts.length,pages:notes.length});
  await meter(true);
  log("已核对原话、事实、归属、时间及正文",ids.length,facts.length,notes.length);
}
async function review(topics:Topic[]) {
  assert(!await Bun.file(dir+"/written.json").exists());
  assert.equal((await read("frozen")).source,source);
  const ids:string[]=await read("sources");
  const order=new Map(topics.map((t,i)=>[t.id,i]));
  const seq=new Map(ids.map((id,i)=>[id,i]));
  const originalState=await read("initial");
  const inspect=async()=>{
    const s=await native.inspect();
    // Restore can change DB row order. Keep the original page and time order in both arms.
    s.topics.sort((a,b)=>(order.get(a.id)??Infinity)-(order.get(b.id)??Infinity));
    s.facts.sort((a,b)=>(seq.get(a.source)??Infinity)-(seq.get(b.source)??Infinity));
    return s;
  };
  const before=topology(originalState.facts,ids,ids.length);
  const batches:unknown[]=[], passes:unknown[]=[], refreshes:unknown[]=[];
  const start=performance.now();
  segment(10,"deep");
  if(arm!=="A"){
    const model=track(models[config.model],"plan");
    const options={...config,deep:{...config.deep,factNeighbors:arm==="B"?0:config.deep.factNeighbors,
      factCheckLimit:arm==="C"?0:config.deep.factCheckLimit}};
    for(let n=0;n<10;n++){
      const r=await runMemoryDream({db,redis,prefix,sessionId:scope.id,model,config:options,mode:"deep",
        adapter:key=>{
          assert.equal(key,partition);
          return {...adapter(key),maintenance:{...native,inspect,async refresh(ids,policy,guard) {
            const reused=await native.refresh(ids,policy,guard);
            if(ids.length){
              refreshes.push({batch:batches.length,ids,reused});
              await save("refreshes",refreshes);
              log("请求刷新",ids.length,"页，复用",reused??0);
            }
            return reused;
          }}};
        },decide:async(m,rev,p,t)=>{
          const edits=await propose(m,rev,p,t);
          batches.push({topics:rev.topics.map(x=>x.title),factLinks:rev.factLinks,facts:rev.facts.length,sources:rev.sources.length,edits});
          await save("batches",batches);
          log("复核批次",batches.length,"页",rev.topics.length,"事实",rev.facts.length,"提议",edits.length);
          return edits;
        }});
      passes.push(r);
      if(r.status==="done"||r.status==="unchanged")break;
      if(r.status!=="partial"||n===9)throw Error("Incomplete review "+r.status);
    }
  }
  await native.settle();
  const seconds=(performance.now()-start)/1000;
  const state=await inspect(),after=topology(state.facts,ids,ids.length);
  await meter(true);
  await save("window-10",state);
  await save("review",{before,after,passes,seconds});
  await save("written",{count:ids.length});
  log("归类",before.clean.length,"→",after.clean.length);
}
async function run() {
  assert(/^reports\/dreaming-abc-[a-f0-9-]{36}\/A$/.test(source)&&!source.startsWith(base));
  assert.deepEqual(await original("dialogue"),dialogue);
  const ids:string[]=await original("sources");
  const {topics,facts}:{topics:Topic[];facts:Fact[]}=await original("window-10");
  assert(ids.length===500 && new Set(ids).size===500 && facts.every(f=>ids.includes(f.source)));
  assert.equal((await original("runs")).length,0);
  if(process.argv.includes("--seed"))return seedArchive(ids,topics,facts);
  if(process.argv.includes("--restore")||process.argv.includes("--verify")){
    segment(0,"setup");
    return restore(ids,topics,facts);
  }
  if(process.argv.includes("--review"))return review(topics);
  if(process.argv.includes("--drop-seed")){
    assert(arm==="A" && await Bun.file(seedFile).exists());
    await request("/v1/default/banks/"+seed,{method:"DELETE"});
    return;
  }
  throw Error("Missing action");
}
try{await run()}finally{await close()}
