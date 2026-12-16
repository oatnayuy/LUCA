// Compare paired runs with identical evidence, independent of the original 500-turn write costs.
import assert from "node:assert/strict";
import { dialogue, checks, matters, pages } from "./agent-eval/dream-season";
import { compare, tokenCost, topology } from "./agent-eval/season-measures";
import type { Verdict } from "./agent-eval/judge";
import type { Fact } from "../src/memory/dreaming/types";
import type { Topic } from "../src/memory/topics";

const root = process.argv[2];
assert(/^reports\/dreaming-abc-[a-f0-9-]{36}$/.test(root));
const labels: Record<string,string> = { A:"不整理", B:"旧版", C:"双路选页", D:"双路和直接判断归属（中间版）", E:"双路和独立核对名称" };
const arms = process.argv.slice(3).length ? process.argv.slice(3) : ["A","B","C","E"];
const passed = (scores: boolean[]) => scores.filter(Boolean).length;
const line = (...fields: unknown[]) => "| " + fields.join(" | ") + " |";
const hash = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
const quote = (s:string) => s.split("\n").map(x=>"> "+x).join("\n");
type Snapshot = { facts: Fact[]; topics: Topic[] };
type Pass = { edits:number; pages:number; reused:number; rejected:number; sources:number };
async function summarize(arm:string) {
  assert(Object.hasOwn(labels,arm));
  const dir = root+"/"+arm;
  const read = (k:string) => Bun.file(dir+"/"+k+".json").json();
  const trial = await read("trial"), result = await read("evaluated");
  const ids: string[] = await read("sources");
  const initial: Snapshot = await read("initial"), final: Snapshot = await read("window-10");
  const frozen = await read("frozen");
  assert(result.calibrated && result.cards===114 && result.scopeCount===dialogue.length);
  assert(frozen.turns===500 && new Set(ids).size===500 && initial.facts.length===frozen.facts);
  const order = (s:Snapshot) => s.facts.map(f=>[ids.indexOf(f.source),f.topic,f.text,Date.parse(f.time)]).sort();
  const fingerprint = hash([trial.hash,frozen.source,initial.topics.map(t=>[t.id,t.title,t.scope]).sort(),order(initial)]);
  const before = topology(initial.facts,ids,500), after = topology(final.facts,ids,500);
  const corrected = after.clean.filter(i=>!before.clean.includes(i)).map(i=>matters[i].name);
  const harmed = before.clean.filter(i=>!after.clean.includes(i)).map(i=>matters[i].name);
  const mapping = await read("mapping"), answers = await read("answers");
  const cards: {key:string;goal:string;actual:string}[] = await read("cards");
  const lines: Verdict[] = (await Bun.file(dir+"/judgments.jsonl").text()).trim().split("\n").map(s=>JSON.parse(s));
  const verdict = new Map(lines.filter(v=>v.score!=null).map(v=>[v.key,v]));
  const get = (key:string) => verdict.get(mapping[key])!;
  const ok = (key:string) => get(key).score!>=.8;
  const qa = checks.map(c=>ok(c.key)), pg = pages.map(i=>ok("page/"+i));
  const state = await read("review"), runs:Pass[] = state.passes;
  const calls:Parameters<typeof tokenCost>[0] = await read("usage");
  const coverage = await read("coverage");
  assert(coverage.total===coverage.observed && !coverage.missing);
  const costs = (...phases:string[])=>tokenCost(calls.filter(c=>phases.includes(c.phase)));
  const judge = tokenCost(lines.flatMap(v=>v.usage.map(u=>({phase:"judge",kind:"DeepEval",model:v.model,
    input:u.prompt_tokens,output:u.completion_tokens,cached:u.prompt_tokens_details?.cached_tokens}))));
  const deep = costs("deep"), answer = costs("qa"), total = costs("deep","qa");
  const planner = tokenCost(calls.filter(c=>c.phase==="deep" && c.kind==="plan"));
  const hs = tokenCost(calls.filter(c=>c.phase==="deep" && c.kind!=="plan"));
  const updated = final.facts.flatMap(f=>{
    const prior = initial.facts.find(t=>t.document===f.document);
    return prior && prior.topic!==f.topic ? [{turn:ids.indexOf(f.source)+1, text:f.text,
      from:initial.topics.find(t=>t.id===prior.topic)?.title, to:final.topics.find(t=>t.id===f.topic)?.title}] : [];
  });
  const cardsByKey = new Map(cards.map(c=>[c.key,c]));
  const keys=[...checks.map(c=>c.key),...pages.map(i=>"page/"+i)];
  const details=["# "+arm+" · "+labels[arm],"","评分不低于 0.8 计为通过。先列出低分项。",""];
  for (const key of keys.sort((x,y)=>get(x).score!-get(y).score!)) {
    const card=cardsByKey.get(mapping[key])!, a=answers[key];
    details.push("### "+(a?.question ?? matters[Number(key.split("/")[1])].name)+"（"+get(key).score+"）","",card.goal,"");
    if(a) details.push(quote(a.text),"","<details><summary>检索材料</summary>","",quote(a.evidence),"","</details>","");
    else for(const p of JSON.parse(card.actual).pages) details.push("**"+p.title+"**","",quote(p.body),"");
    details.push(get(key).reason??"","");
  }
  await Bun.write(dir+"/report.md",details.join("\n"));
  const structure:{bodyComplete:boolean;complete:boolean}[]=await read("structure");
  return {arm,fingerprint,qa,pg,corrected,harmed,updated,before,after,deep,planner,hs,answer,total,judge,coverage,
    seconds:runs.length?state.seconds:0,refresh:runs.reduce((n,v)=>n+v.pages-v.reused,0),
    rawFacts:structure.filter(t=>t.complete).length,body:structure.filter(t=>t.bodyComplete).length,
    misses:keys.filter(k=>!ok(k)),retained:final.facts.length};
}
const results=await Promise.all(arms.map(summarize));
assert.equal(new Set(results.map(x=>x.fingerprint)).size,1);
const first=results[0];
const report=["# 同一份 500 轮快照的 Dreaming 对照","","## 结果","",
  line("方案","归类正确","问答","抽查页","整理估算元","90 问估算元","合计估算元","整理秒数"),
  line("---","---:","---:","---:","---:","---:","---:","---:")];
for(const r of results) report.push(line("["+r.arm+" · "+labels[r.arm]+"]("+r.arm+"/report.md)",r.after.clean.length+"/50",
  passed(r.qa)+"/90",passed(r.pg)+"/20",r.deep.rmb.toFixed(4),r.answer.rmb.toFixed(4),r.total.rmb.toFixed(4),r.seconds.toFixed(1)));
report.push("","点击方案名可以读到每道题的回答、证据和评分理由。","","## 费用分解","",
  line("组","规划与复核次数","整理 Token","规划与复核元","Hindsight 整理元","请求刷新页次","评分另计元","服务用量记录","缺缓存量记录"),
  line("---","---:","---:","---:","---:","---:","---:","---:","---:"));
for(const r of results) report.push(line(r.arm,r.planner.count,r.deep.tokens,r.planner.rmb.toFixed(4),r.hs.rmb.toFixed(4),
  r.refresh,r.judge.rmb.toFixed(4),r.coverage.observed+"/"+r.coverage.total,r.total.unreported));
report.push("",results.some(r=>r.total.example)?"使用项目示例价，每百万未缓存输入、缓存输入和输出分别按 1、0.2、4 元估算。":"按已配置的模型价格估算。",
  "只算恢复后整理和答题的用量。未计原来的在线写入、重建索引、准备快照、开发探查和本机运行开销。评分单列。缓存缺报按零命中计算。","","## 逐题分歧","",line("问题",...arms),line("---",...arms.map(()=>"---")));
for(const [i,c] of checks.entries()) if(new Set(results.map(r=>r.qa[i])).size>1)report.push(line(c.text,...results.map(r=>r.qa[i]?"通过":"未通过")));
for(const [i,k] of pages.entries()) if(new Set(results.map(r=>r.pg[i])).size>1)report.push(line("页面 · "+matters[k].name,...results.map(r=>r.pg[i]?"通过":"未通过")));
report.push("","## 同一份记忆的变化","",line("组","修好事项","原正确事项变差","三项核心事实齐全","正文三项齐全","归属变动条数","未混入闲聊"),
  line("---","---","---","---:","---:","---:","---:"));
for(const r of results)report.push(line(r.arm,r.corrected.join("、")||"无",r.harmed.join("、")||"无",r.rawFacts+"/50",r.body+"/50",r.updated.length,(150-r.after.noise)+"/150"));
report.push("","每件事的现值、对接人、登记码都出现即算三项齐全。归类要求一件事只在单独一页里，且没有串入其他事项。","");
for(const r of results)for(const u of r.updated)report.push("- "+r.arm+" 组第 "+u.turn+" 轮从「"+u.from+"」移到「"+u.to+"」。"+u.text);
report.push("","## 方法","","从上次未额外整理的 A 组恢复同一份合成对话、主题与原始事实。用 Hindsight 本地导入功能重建索引，逐一核对原始归属、文本、时间、范围和 50 页正文。每组单独使用测试账号、会话、记忆库和 Redis 前缀。",
  "整理组各执行一次覆盖全部合格原话的深度整理，允许分批。全部跑相同的 90 道盲答题和 20 个页面审核。独立模型通过 DeepEval 打分，每组另有 4 张校准卡。每项只评一次，不能用一次运行的差距推断长期准确率。",
  "内容校验摘要为 `"+first.fingerprint+"`。各组使用不同数据库标识，比较前已按原始轮次对齐。","");
const comparisons=results.slice(1).map(r=>({from:first.arm,to:r.arm,qa:compare(first.qa,r.qa),pages:compare(first.pg,r.pg)}));
const notes=Bun.file(root+"/notes.md");
if(await notes.exists())report.splice(1,0,"",(await notes.text()).trim(),"");
await Bun.write(root+"/comparison.json",JSON.stringify({results,comparisons},null,2));
await Bun.write(root+"/report.md",report.join("\n"));
console.log(report.slice(0,12).join("\n"));
