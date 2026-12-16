import assert from "node:assert/strict";
import { dialogue, checks, pages, matters } from "./agent-eval/dream-season";
import { anchors } from "./agent-eval/judge";
import type { Verdict } from "./agent-eval/judge";
import { compare, tokenCost, topology } from "./agent-eval/season-measures";
import { confusion } from "./agent-eval/metrics";

const base = process.argv[2];
assert(/^reports\/proactive-abc-[0-9a-f-]{36}$/.test(base));
const arms = ["A","B","C"];
const correct = (items:boolean[])=>items.filter(Boolean).length;
const plus = (rows:number[])=>rows.reduce((n,x)=>n+x,0);
const times = (s:string)=>new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",dateStyle:"short",timeStyle:"short"}).format(new Date(s));
type Initial = {id:string;state:string;turn:number;originTurn:number;evidence:string;objective:string;dueAt:string;createdAt:string;revision:number};
type Call = Parameters<typeof tokenCost>[0][number] & {stage?:string;id?:string};
type Proposal = {messageId:string;operation:string;quote:string;objective:string;id?:string };
type Line = {receivedAt?:string; reads?:string[]; batch:string[]; proposals:Proposal[]};
function sum(rows:Call[]) {
  const cost=tokenCost(rows);
  return {
  ...cost, rmb:cost.example||cost.missing||cost.unreported?null:cost.rmb, input:plus(rows.map(c=>c.input??0)), output:plus(rows.map(c=>c.output??0)),
  cached:plus(rows.map(c=>c.cached??0)), reranks:rows.filter(c=>c.kind==="HS rerank").length,
  embed:plus(rows.filter(c=>c.kind==="embed").map(r=>r.input??0)),
  };
}
const n = (a:number)=>a.toLocaleString("en-US");
const ratio = (a:number,b:number)=>b?(100*a/b).toFixed(1)+"%":"—";
const keySet = new Set<string>();
async function result(arm:string) {
  const dir=base+"/"+arm;
  const json=(name:string)=>Bun.file(dir+"/"+name+".json").json();
  const trial=await json("trial");
  keySet.add(trial.hash);
  assert.deepEqual(await json("dialogue"),dialogue);
  assert.deepEqual(await json("questions"),{checks,pages,matters});
  const initial:Initial[]=await json("initial");
  const active=initial.filter(x=>x.state==="ready");
  const sources:string[]=await json("sources");
  const batches:Line[]=await json("assignments");
  assert.equal(new Set(sources).size,500);
  assert.deepEqual(batches.flatMap(r=>r.batch),sources);
  const proposals=batches.flatMap(r=>r.proposals??[]);
  const judgments:Call[]=[];
  async function readScores(sub:string) {
    const rows:Verdict[]=(await Bun.file(dir+"/"+sub+"judgments.jsonl").text()).trim().split("\n").map(l=>JSON.parse(l));
    const verdicts=new Map(rows.filter(v=>v.score!=null).map(v=>[v.key,v]));
    for(const a of anchors)assert.equal(verdicts.get(a.key)!.score!>=.8,a.anchor,"judge calibration");
    for(const row of rows)for(const u of row.usage)judgments.push({kind:"judge",phase:"judge",model:row.model,
      input:u.prompt_tokens,output:u.completion_tokens,cached:u.prompt_tokens_details?.cached_tokens});
    return (key:string)=>{
      const v=verdicts.get(key);
      assert(v && v.score!=null,"unscored "+key);
      return {pass:v.score>=.8,score:v.score,reason:v.reason};
    };
  }
  const mapping=await json("follow-mapping");
  const check=Object.keys(mapping).length ? await readScores("follow/") : undefined;
  const rows=active.map(r=>{
    const source=dialogue[r.turn-1];
    const due=times(r.dueAt);
    const intake=batches.find(b=>b.batch.includes(sources[r.turn-1]))?.receivedAt ?? r.createdAt;
    const next=times(new Date(+new Date(intake)+86400000).toISOString()).slice(0,10);
    const hour=Number(due.slice(11,13));
    const validTime=due.startsWith(next) && hour>=8 && hour<20;
    assert(source.text.includes(r.evidence.split("\n")[0]));
    const verdict=source.purpose==="pending"?check!(mapping[r.id]):undefined;
    return {...r,source:source.text,purpose:source.purpose,due,validTime,verdict};
  });
  const graded=rows.filter(x=>x.verdict?.pass);
  const unique=(r:Initial[])=>new Set(r.map(x=>x.turn)).size;
  const firstHits = new Set(proposals.filter(p=>p.operation==="schedule").map(p=>sources.indexOf(p.messageId)+1));
  const truth=dialogue.filter(t=>t.purpose==="pending");
  const bySource=dialogue.map(t=>({turn:t.number,text:t.text,expected:t.purpose==="pending",actual:rows.some(r=>r.turn===t.number)}));
  const hits=confusion(bySource);
  const discovery={
    reads:batches.flatMap(r=>r.reads??[]), proposed:proposals.length, scheduled:initial.length, updates:proposals.filter(p=>p.operation==="schedule"&&p.id!==undefined).length,
    closed:initial.length-active.length, replaced:rows.filter(r=>r.originTurn!==r.turn).map(r=>[r.originTurn,r.turn]),
    proposalMatrix:confusion(bySource.map(x=>({...x,actual:firstHits.has(x.turn)}))),
    active:active.length, ...hits, valid:unique(graded),timely:unique(graded.filter(x=>x.validTime)),
    mismatches:bySource.filter(t=>t.expected!==t.actual), incorrectTimes:rows.filter(r=>!r.validTime).length,
    records:rows,
  };
  assert.equal(truth.length,50);
  const outcome=await json("outcome");
  const final:Initial[]=outcome.final;
  const calls:Call[] = await json("usage");
  const coverage=await json("coverage");
  assert.equal(coverage.total,calls.filter(x=>x.id).length);
  const wake:Call[]=(await json("wakes")).map((c:Call)=>({...c,phase:"wake",kind:c.stage!}));
  const write=calls.filter(c=>c.phase==="write");
  const process=[...calls.filter(c=>c.phase==="wake"),...wake];
  const decisions=wake.filter(x=>x.stage==="decide"||x.stage==="fallback");
  const reviews=wake.filter(x=>x.stage==="review");
  const actions:{id:string;result:string}[]=await json("actions");
  const deferred=actions.filter(a=>a.result==="deferred").length;
  const execution={deferred,deferredItems:new Set(actions.filter(a=>a.result==="deferred").map(a=>a.id)).size, sent:outcome.deliveries.length, tasks:outcome.tasks.length,
    failed:final.filter(r=>r.state==="failed").length, later:final.filter(r=>r.state==="ready").length,
    complete:final.filter(r=>r.state==="closed").length-discovery.closed,decisions:decisions.length, reviews:reviews.length };
  const snapshot=await json("window-10");
  const summary=topology(snapshot.facts,sources,500);
  const evaluation=await json("evaluated");
  assert(evaluation.calibrated&&evaluation.scopeCount===500);
  const index=await json("mapping"),scores=await readScores("");
  const qa=checks.map(c=>scores(index[c.key]));
  const pg=pages.map(i=>scores(index["page/"+i]));
  const structure=await json("structure");
  const direct=await json("answers");
  const evalRows=[...checks.map((c,i)=>({name:c.text,...qa[i],actual:direct[c.key].text})),
    ...pages.map((p,i)=>({name:"页面 · "+matters[p].name,...pg[i],actual:""}))];
  const quality={topics:snapshot.topics.length,facts:snapshot.facts.length,clean:summary.clean.length,split:summary.split,
    missing:summary.missing,mixed:summary.mixedPages,noise:summary.noise,coverage:summary.retained,
    body:structure.filter((r:{bodyComplete:boolean})=>r.bodyComplete).length,
    pending:structure.filter((r:{pending:boolean})=>r.pending).length,
    settled:await json("settled"),qa:correct(qa.map(r=>r.pass)),pg:correct(pg.map(r=>r.pass)),
    current:checks.filter(c=>c.key.startsWith("current/")&&direct[c.key].match).length,
    mean:plus(evalRows.map(r=>r.score))/evalRows.length, failures:evalRows.filter(r=>!r.pass)};
  const cost={extract:sum(write.filter(c=>c.kind==="extract")), discover:sum(write.filter(c=>c.kind==="discover")),
    native:sum(write.filter(c=>c.kind!=="extract" && c.kind!=="discover")),
    write:sum(write),decisions:sum(decisions),reviews:sum(reviews), wake:sum(process),runtime:sum([...write,...process]),
    qa:sum(calls.filter(c=>c.phase==="qa")),judges:sum(judgments)};
  const report=["# "+arm+" 组逐条核验","","## 跟进事项","","|来源轮次|用户原话|复查目标|上海时间|判定|","|---:|---|---|---|---|",
    ...rows.sort((a,b)=>a.turn-b.turn).map(r=>"|"+[r.turn,r.source,r.objective,r.due,r.verdict?.pass?(r.validTime?"正确":"时间不符"):r.verdict?.reason??"误建"].join("|")+"|"),
    "","## 未进入待复查清单的事项","",...bySource.filter(x=>x.expected&&!x.actual).map(r=>"- 第 "+r.turn+" 轮　"+r.text),
    "","## 实际发送","",...outcome.deliveries.map((d:{content:string;at:string})=>"- "+times(d.at)+"　"+d.content),
    "","## 记忆盲评","",...evalRows.map(x=>"### "+x.name+"　"+x.score+"\n\n"+(x.actual?x.actual+"\n\n":"")+x.reason+"\n")];
  await Bun.write(dir+"/assessment.md",report.join("\n"));
  return {arm,discovery,execution,quality,cost,qa:qa.map(x=>x.pass),pg:pg.map(x=>x.pass)};
}
const results=await Promise.all(arms.map(result));
assert.equal(keySet.size,1);
const comparison=results.slice(1).map(x=>({arm:x.arm,qa:compare(results[0].qa,x.qa),pages:compare(results[0].pg,x.pg)}));
await Bun.write(base+"/comparison.json",JSON.stringify({results,comparison},null,2));
for(const {arm,discovery:d,execution:e,quality:q,cost:c} of results)console.log(arm,
  "active",d.active,"tp",d.tp,"fp",d.fp,"P",ratio(d.valid,d.active),"R",ratio(d.valid,50),"timely",d.timely,
  "sent",e.sent,"qa",q.qa,"page",q.pg,"extract",n(c.extract.tokens),"total",n(c.runtime.tokens));

type Measure = (x: typeof results[number])=>number|string;
const table = (rows:[string,Measure][])=>["|项目|A|B|C|","|---|---:|---:|---:|",
  ...rows.map(([label,get])=>"|"+label+"|"+results.map(r=>get(r)).join("|")+"|")].join("\n");
const setting=(await Bun.file(base+"/B/settings.json").json()).discovery;
const independent=typeof setting==="object";
await Bun.write(base+"/policy.txt",(independent?setting.policy:setting)+"\n");
type HistoryRow = {
  arm:string; index:number; text:string; history:string; expected:boolean; exact:boolean;
  actual:boolean; reads:string[]; calls:unknown[]; tokens:number;
};
async function historyReport() {
  const optional = Bun.file(base+"/history-check.json");
  const required = Bun.file(base+"/history-required.json");
  if (!await optional.exists() || !await required.exists()) return [];
  const data:HistoryRow[][] = await Promise.all([optional.json(),required.json()]);
  const key = (r:HistoryRow) => JSON.stringify([r.arm,r.index,r.text,r.history,r.expected]);
  assert.deepEqual(data[0].map(key).sort(),data[1].map(key).sort());
  const summary = [];
  for (const [i,rows] of data.entries()) {
    for (const arm of arms) {
      const group = rows.filter(r=>r.arm===arm);
      const open = group.filter(r=>r.expected);
      const closed = group.filter(r=>!r.expected);
      const indices = new Set(group.map(r=>r.index));
      assert(indices.size && open.length===indices.size && closed.length===indices.size);
      for (const index of indices) {
        const yes = open.find(r=>r.index===index);
        const no = closed.find(r=>r.index===index);
        assert(yes && no && yes.text===no.text && yes.history!==no.history,"Unpaired history");
      }
      summary.push("|"+[i?"要求 C 先查":"按需",arm,open.filter(r=>r.exact).length+"/"+open.length,
        closed.filter(r=>r.actual).length+"/"+closed.length,group.filter(r=>r.reads.length).length+"/"+group.length,
        plus(group.map(r=>r.reads.length)),plus(group.map(r=>r.calls.length)),n(plus(group.map(r=>r.tokens)))].join("|")+"|");
    }
  }
  return ["## 旧记录决定是否复查的补测","",
    "每对样本的新消息相同，之前的准备事项分别处于未完成和已完成状态，中间隔着五轮闲聊。正例要求恰好创建一条跟进且目标含对应事项关键词。负例创建任何跟进都算误建。仅统计发现模型用量，单独计分。","",
    "|查询策略|组|正确跟进|误建|查过的样本|查询次数|模型请求|Token|","|---|---|---:|---:|---:|---:|---:|---:|",...summary,"",
    "[按需查询逐题记录](history-check.json) · [要求先查逐题记录](history-required.json)",""];
}
const report = [
  "# 500 轮主动发现对照数据", "",
  independent ? "A 关闭主动发现，B 独立发现且禁用查询工具，C 独立发现且允许只读查询。三组从空库写入，发送前额外审核均关闭。" :
  "A 关闭自主发现，B 开启自主发现，C 开启自主发现和发送前独立模型审核。三组从空库独立写入，相同策略在 B、C 会有生成波动。", "",
  "## 能不能发现值得复查的事项", "",
  "50 轮明确待决，450 轮无需创建新的复查事项。准确率按全部 500 轮计算，精确率只看建出来的跟进，召回率只看该建的 50 条。先按来源去重，再由独立模型核验具体对象。", "",
  table([
    ["写入过程中曾被选中的待决来源",r=>r.discovery.proposalMatrix.tp],
    ["写入过程中曾被选中的负例",r=>r.discovery.proposalMatrix.fp],
    ["新建 / 改写 / 关闭",r=>[r.discovery.scheduled,r.discovery.updates,r.discovery.closed].join(" / ")],
    ["写入结束时仍待复查",r=>r.discovery.active],
    ["命中 / 误建 / 正确忽略 / 漏掉",({discovery:d})=>[d.tp,d.fp,d.tn,d.fn].join(" / ")],
    ["按来源判断的准确率",({discovery:d})=>ratio(d.tp+d.tn,500)],
    ["按来源判断的精确率",({discovery:d})=>ratio(d.tp,d.tp+d.fp)],
    ["按来源判断的召回率",r=>ratio(r.discovery.tp,50)],
    ["来源和复查目标均通过盲评",r=>r.discovery.valid],
    ["目标精确率",({discovery:d})=>ratio(d.valid,d.active)],
    ["目标召回率",r=>ratio(r.discovery.valid,50)],
    ["目标和次日白天排期都正确",r=>r.discovery.timely+"/50"],
    ["首轮复查时主线请求数",r=>r.execution.decisions],
    ["独立模型审核次数",r=>r.execution.reviews],
    ["延后执行次数 / 涉及事项数",r=>r.execution.deferred+" / "+r.execution.deferredItems],
    ["实际送达 / 仍待复查 / 执行失败",({execution:e})=>[e.sent,e.later,e.failed].join(" / ")],
  ]),"","复查时间按上海次日 08:00 至 20:00（不含）计。先完整写入，再将测试时钟推进到各条首次复查的时间。推进时会一并处理已经到期的重试，同一事项可能延后多次或延后再发送。仍待复查包括冷却和重新预约。没有把延后算作发送，也没有模拟后续无限复查。","",
  "## 记忆效果","",table([
    ["来源覆盖（含假设，满分 350）",r=>r.quality.coverage],
    ["闲聊入库（共 150 轮）",r=>r.quality.noise],
    ["事实数 / 页面数",r=>r.quality.facts+" / "+r.quality.topics],
    ["无错拆或跨主题混合",r=>r.quality.clean+"/50"],
    ["底层记录有未决状态",r=>r.quality.pending+"/50"],
    ["单页含最终值、对接人及编号",r=>r.quality.body+"/50"],
    ["当前值三项在回答中全出现",r=>r.quality.current+"/50"],
    ["DeepEval 问答通过",r=>r.quality.qa+"/90"],
    ["DeepEval 页面通过",r=>r.quality.pg+"/20"],
    ["110 题平均分",r=>r.quality.mean.toFixed(3)],
  ]),"","独立问题和页面的通过线均为 0.8。所有正式题与原 500 轮实验沿用同一套标准，校准卡另计。计数与盲评分别保留。","",
  "## 已报告用量","",table([
    ["提取请求数",r=>r.cost.extract.count],
    ["提取输入 / 输出",r=>n(r.cost.extract.input)+" / "+n(r.cost.extract.output)],
    ["提取命中缓存的输入",r=>n(r.cost.extract.cached)],
    ["提取合计",r=>n(r.cost.extract.tokens)],
    ["独立发现请求数",r=>r.cost.discover.count],
    ["独立发现模型用量",r=>n(r.cost.discover.tokens)],
    ["发现阶段只读查询次数",r=>r.discovery.reads.length],
    ["Hindsight 写入期间（含向量化、检索）",r=>n(r.cost.native.tokens)],
    ["复查主线",r=>n(r.cost.decisions.tokens)],
    ["发送前独立审核",r=>n(r.cost.reviews.tokens)],
    ["复查整体（含 Hindsight 查询和审核）",r=>n(r.cost.wake.tokens)],
    ["运行合计（写入加首次复查）",r=>n(r.cost.runtime.tokens)],
    ["其中向量化",r=>n(r.cost.runtime.embed)],
    ["其中缓存命中",r=>n(r.cost.runtime.cached)],
    ["另有未提供 Token 的重排请求数",r=>r.cost.runtime.reranks],
    ["其他未提供完整 Token 的请求数",r=>r.cost.runtime.missing-r.cost.runtime.reranks],
    ["90 题问答与查询（另计）",r=>n(r.cost.qa.tokens)],
    ["DeepEval 含校准（另计）",r=>n(r.cost.judges.tokens)],
  ]),"","总量为各类已知输入与输出 Token 之和。不同模型的 Token 单价不同，缓存也会改变价格。没有重排 Token、完整缓存明细和实际单价，不能据此推算真实账单。单价、用量或缓存明细不全时，金额字段留空。","",
  ...await historyReport(),
  "## 明细","",...arms.map(a=>"- ["+a+" 组逐题复核]("+a+"/assessment.md)"),
  "- [汇总指标与逐题配对](comparison.json)",
  "- [主动发现策略](policy.txt)",
];
await Bun.write(base+"/metrics.md",report.join("\n")+"\n");
