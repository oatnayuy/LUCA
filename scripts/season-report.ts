import { dialogue,checks,pages,matters } from "./agent-eval/dream-season";
import { compare,rewind,tokenCost,topology } from "./agent-eval/season-measures";
import type { Verdict } from "./agent-eval/judge";
import { distribution } from "./agent-eval/metrics";

const base=process.argv[2];
if(!/^reports\/dreaming-abc-[0-9a-f-]{36}$/.test(base))throw Error("Give the trial directory");
const groups=["A","B","C"];
const kinds:Record<string,string>={current:"当前决定、编号和对接人",history:"历史和未采纳提议",pending:"明确尚未决定",constraint:"保留未修改的要求",unknown:"未提供的信息",pair:"跨两个主题核对"};
const titles:Record<string,string>={A:"只用在线记忆",B:"固定周期",C:"按需触发"};
const modes:Record<string,string>={skip:"跳过",daily:"日常",deep:"深度"};
const reasons:Record<string,string>={fixed:"固定周期",growth:"新主题",volume:"新增事实",audit:"定期复查",overlap:"标题相似",deferred:"暂缓归类"};
const row=(...fields:unknown[])=>"|"+fields.join("|")+"|";
const pct=(x:number)=> (100*x).toFixed(1)+"%";
const int=(x:number)=>x.toLocaleString("en-US");
const fraction=(arr:boolean[])=>arr.filter(Boolean).length+"/"+arr.length;
const quote=(s:string)=>s.split("\n").map(l=>"> "+l).join("\n");
const root=(group:string,name:string)=>base+"/"+group+"/"+name;
const assert=(ok:unknown,msg:string)=>{if(!ok)throw Error(msg)};
type Call=Parameters<typeof tokenCost>[0][number]&{id?:string;window:number};
type Pass={n:number;day:number;mode:string;reasons:string[];similar:number;added:number;created:number;deferred:number;
  facts:number;topics:number;afterFacts:number;afterTopics:number;seconds:number;runs:{runs:string[];edits:number;pages:number}[]};
async function summarize(arm:string) {
  const read=(n:string)=>Bun.file(root(arm,n+".json")).json();
  const trial=await read("trial"),complete=await read("evaluated"),coverage=await read("coverage");
  assert(complete.calibrated&&complete.scopeCount===500,"Incomplete "+arm);
  const events:Pass[]=(await read("progress")).events;
  const calls:Call[]=await read("usage"), sources:string[]=await read("sources");
  const undoLog=await read("runs");
  assert(events.length===10&&events.at(-1)?.n===10&&sources.length===500,"Missing data");
  assert(JSON.stringify(await read("dialogue"))===JSON.stringify(dialogue)&&
    JSON.stringify(await read("questions"))===JSON.stringify({checks,pages,matters}),"Fixture changed");
  const lines:Verdict[]=(await Bun.file(root(arm,"judgments.jsonl")).text()).trim().split("\n").map(s=>JSON.parse(s));
  const verdicts=new Map(lines.filter(v=>v.score!=null).map(v=>[v.key,v]));
  const index=await read("mapping"),answers=await read("answers"),notes=await read("notes");
  const cards=new Map<string,{actual:string;goal:string}>((await read("cards")).map((v:{key:string})=>[v.key,v]));
  const score=(key:string)=>verdicts.get(index[key])!.score!;
  const qa=checks.map(c=>score(c.key)>=.8),pg=pages.map(i=>score("page/"+i)>=.8);
  const current=checks.filter(c=>c.key.startsWith("current/"));
  const exact=current.map(c=>answers[c.key].match as boolean);
  const evidence=current.map(c=>answers[c.key].hit as boolean);
  const structure=await read("structure");
  const stages=[];
  for(const event of events) {
    const facts=(await read("window-"+event.n)).facts;
    const before=topology(rewind(facts,event,undoLog),sources,event.n*50);
    const after=topology(facts,sources,event.n*50);
    const fixed=after.clean.filter(i=>!before.clean.includes(i));
    const harmed=before.clean.filter(i=>!after.clean.includes(i));
    const spend=tokenCost(calls.filter(c=>c.window===event.n&&["daily","deep"].includes(c.phase)));
    stages.push({event,before,after,fixed,harmed,spend});
  }
  const spent=(...types:string[])=>tokenCost(calls.filter(c=>types.includes(c.phase)));
  const grading=tokenCost(lines.flatMap(v=>v.usage.map(u=>({phase:"judge",kind:"DeepEval",model:v.model,
    input:u.prompt_tokens,output:u.completion_tokens,cached:u.prompt_tokens_details?.cached_tokens}))));
  const totals={write:spent("write"),dream:spent("daily","deep"),qa:spent("qa"),total:tokenCost(calls),
    grading,nativeWrite:tokenCost(calls.filter(c=>c.phase==="write"&&c.kind!=="extract")),
    hsDream:tokenCost(calls.filter(c=>["daily","deep"].includes(c.phase)&&c.kind!=="plan"))};
  const missing=checks.filter(c=>answers[c.key].empty).length;
  const markers=checks.filter(c=>answers[c.key].marker).length;
  const report=["# "+arm+" 组 · "+titles[arm],"","## 每 50 轮的变化","",
    "|天数|策略|触发原因|整理前后页数|归类干净的主题数|修好|变差|修改|刷新|整理耗时|整利用量|",
    "|---:|---|---|---|---|---:|---:|---:|---:|---:|---:|"];
  for(const {event:e,before,after,fixed,harmed,spend} of stages){
    report.push(row(e.day,modes[e.mode],e.reasons.map(r=>reasons[r]).join("、")||"—",e.topics+" → "+e.afterTopics,
      before.clean.length+" → "+after.clean.length+" / "+after.active,fixed.length,harmed.length,
      e.runs.reduce((sum,r)=>sum+r.edits,0),e.runs.reduce((sum,r)=>sum+r.pages,0),e.seconds.toFixed(1)+" 秒",int(spend.tokens)));
  }
  report.push("","同一事项已有的事实聚在同一页，且该页没有其他事项的事实，才算归类干净。表中修好和变差只计本次整理前后发生的变化，不能反映所有内容遗漏。","","## 逐题复核","","先列扣分项，再列通过项。评分从 0 到 1，0.8 起通过。");
  const keys=[...checks.map(c=>c.key),...pages.map(i=>"page/"+i)];
  for(const key of keys.sort((a,b)=>score(a)-score(b))){
    const card=cards.get(index[key])!;
    const heading=answers[key]?.question??"主题页 · "+matters[Number(key.split("/")[1])].name;
    report.push("","### "+heading+"（"+score(key)+"）","","验收目标　"+card.goal,"");
    if(answers[key])report.push(quote(answers[key].text));
    else for(const p of JSON.parse(card.actual).pages)report.push("**"+p.title+"**","",quote(p.body),"");
    report.push("","评分理由　"+verdicts.get(index[key])!.reason);
    if(answers[key])report.push("","<details><summary>实际检索到的证据</summary>","",quote(answers[key].evidence||"没有查到"),"","</details>");
  }
  await Bun.write(root(arm,"report.md"),report.join("\n")+"\n");
  const final=stages.at(-1)!.after;
  assert(structure.filter((s:{isolated:boolean})=>s.isolated).length===final.clean.length,"Topology differs");
  assert(coverage.total===calls.filter(c=>c.id).length,"Request counts differ");
  return {arm,hash:trial.hash,qa,pg,current:exact,evidence,final,stages,totals,coverage,
    missing,markers,rawMarkers:notes.filter((p:{rawMarker:boolean})=>p.rawMarker).length,
    body:structure.filter((s:{bodyComplete:boolean})=>s.bodyComplete).length,
    facts:structure.filter((s:{complete:boolean})=>s.complete).length,
    unresolved:structure.filter((s:{pending:boolean})=>s.pending).length,
    pageCount:notes.length,chars:notes.reduce((n:number,p:{body:string})=>n+p.body.length,0),
    retrieve:distribution(checks.map(c=>answers[c.key].promptMs)),seconds:events.reduce((sum,e)=>sum+e.seconds,0),
    qaMean:checks.reduce((n,c)=>n+score(c.key),0)/checks.length,pgMean:pages.reduce((n,i)=>n+score("page/"+i),0)/pages.length,
    counts:Object.fromEntries(Object.keys(modes).map(k=>[k,events.filter(e=>e.mode===k).length]))};
}

const single = process.argv[3];
if (single) {
  assert(groups.includes(single), "Expected A, B or C");
  const summary = await summarize(single);
  await Bun.write(root(single, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(root(single, "report.md"), fraction(summary.qa), fraction(summary.pg), summary.totals.total);
  process.exit(0);
}
const results=await Promise.all(groups.map(summarize));
assert(new Set(results.map(r=>r.hash)).size===1,"Different inputs");
const labels=results.map(r=>r.arm);
const report=["# 500 轮三组记忆策略对照","","每组使用同一份合成对话，模拟一个人在 90 天内的 10 次集中交谈。三组从各自的空库出发，使用配置的模型、Hindsight、PostgreSQL 和 Redis。", "",
  "## 最后一轮后用相同问题盲答","",
  "|策略|问答|通过率|页内容通过|归类干净|当前三项证据齐全|回答三项齐全|累计整理耗时|",
  "|---|---:|---:|---:|---:|---:|---:|---:|"];
for(const x of results)report.push(row("["+x.arm+" · "+titles[x.arm]+"]("+x.arm+"/report.md)",fraction(x.qa),pct(x.qa.filter(Boolean).length/x.qa.length),
  fraction(x.pg),x.final.clean.length+"/50",fraction(x.evidence),fraction(x.current),x.seconds.toFixed(1)+" 秒"));
report.push("", "点击策略名可以看到每一题的原文、模型回答、评分理由与实际检索材料。","","### 哪些问题答得好","",row("问题",...labels),row("---","---:","---:","---:"));
for(const k of Object.keys(kinds))report.push(row(kinds[k],...results.map(x=>fraction(x.qa.filter((_,i)=>checks[i].key.startsWith(k+"/"))))));
report.push("","50 道当前问题要求拿到最后选定的值、登记码和对接人。证据列按检索原文检查三项是否齐全，回答列独立检查三项是否出现。该检查不能判断否定、混淆或引用旧值，另用盲评判断完整对错。","",
  "## 花费","",
  "|组别|在线写入 Token|整理 Token|90 问 Token|合计 Token|在线估算元|整理估算元|问答估算元|合计估算元|另计裁判元|",
  "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for(const x of results){
  const costs=[x.totals.write,x.totals.dream,x.totals.qa,x.totals.total];
  report.push(row(x.arm,...costs.map(v=>int(v.tokens)),...costs.map(v=>v.rmb.toFixed(4)),x.totals.grading.rmb.toFixed(4)));
}
report.push("",results.some(x=>x.totals.total.example)?"项目使用示例价。每百万未缓存输入、缓存输入和输出分别按 1、0.2、4 元估算。":"按本机配置的各模型单价估算。",
  "Token 是模型处理文字的计量单位，含向量化、输入、输出和缓存。缓存缺报按零命中估计。未计本机服务、电费和固定助手确认语。裁判单列。Hindsight 异步日志可能跨阶段延迟，分阶段为近似值。","",
  "|组别|日常 / 深度 / 跳过|整理中 Hindsight 用量|Hindsight 日志实收 / 服务记录|缺用量条数|缺缓存条数|召回中位 / 95 分位|空检索|",
  "|---|---:|---:|---:|---:|---:|---:|---:|");
for(const x of results)report.push(row(x.arm,[x.counts.daily,x.counts.deep,x.counts.skip].join(" / "),int(x.totals.hsDream.tokens),
  x.coverage.observed+" / "+x.coverage.total,x.totals.total.missing,x.totals.total.unreported,
  Math.round(x.retrieve.p50!)+" / "+Math.round(x.retrieve.p95!)+" ms",x.missing));
report.push("","## 同一题在不同组的变化","",
  "|基准 → 对照|由错变对|由对变错|都对|都错|净变化|回答通过率变化|总 Token 变化|总估算费用变化|",
  "|---|---:|---:|---:|---:|---:|---:|---:|---:|");
const pairs=[];
for(const [from,to] of [[0,1],[0,2],[1,2]]){
  const x=results[from],y=results[to];
  const pair=compare(x.qa,y.qa);
  const tokenDelta=y.totals.total.tokens/x.totals.total.tokens-1;
  const costDelta=y.totals.total.rmb/x.totals.total.rmb-1;
  const name=x.arm+" → "+y.arm;
  pairs.push({name,...pair,tokenDelta,costDelta});
  report.push(row(name,pair.onlyAfter,pair.onlyBefore,pair.both,pair.neither,pair.onlyAfter-pair.onlyBefore,
    (pair.delta*100).toFixed(1)+" 个百分点",pct(tokenDelta),pct(costDelta)));
}
report.push("","同一组内多道题会共享一个主题，且每组只生成一次。不能用本次差值推断长期稳定的优势。","",
  "## 直接核对整理前后","",
  "|组别|总页数|拆成多页的事项|混入其他事项的页|三项均保留的事项|未决原话有记录|误存的闲聊|整理修好 / 变差|",
  "|---|---:|---:|---:|---:|---:|---:|---:|");
for(const x of results)report.push(row(x.arm,x.pageCount,x.final.split.length,x.final.mixedPages,x.facts+"/50",x.unresolved+"/50",x.final.noise+"/150",
  x.stages.flatMap(s=>s.fixed).length+" / "+x.stages.flatMap(s=>s.harmed).length));
report.push("","依据每条原话的已知事项独立检查归属。使用每次整理保留的撤销日志，在内存中还原整理前的事实归属，不回写数据库。归类干净要求一个事项的已有事实集中在一张页，且不和其他事项共页。修好和变差按每次整理前后归类是否正确计数，同一事项可能被多次计入。未决原话有记录仅代表该条消息至少产生一条事实。","",
  "## 哪些题出现分歧","",row("问题",...labels),row("---","---","---","---"));
for(const [i,q] of checks.entries())if(new Set(results.map(x=>x.qa[i])).size>1)report.push(row(q.text,...results.map(x=>x.qa[i]?"通过":"未通过")));
report.push("","## 试验方式","","- [对话原文](dialogue.md)共有 500 条合成用户发言。50 个事项各含 7 条作用不同的原话，另有 150 条闲聊或通用问题。用户消息和固定确认语交给真实的在线记忆流程，每批 5 轮。历史时间写入原文和事实记录，每个模拟活跃日之间让短期话题提示过期。没有发起 1,500 次开放式聊天生成。","- 三组均开启会话内顺序、当前状态页和 Hindsight 自带整理，保留旧事实，禁用整条替换、去重、到期与降权。A 跳过额外整理。B 每 50 轮检查，奇数次跑日常、偶数次跑深度。C 满 100 条新增事实、20 个新增主题或距上次深度整理达到 30 天且有新事实，满足任一项就深度整理。否则有至少 2 对相似标题或至少 2 次暂缓归类时日常整理。标题用相同分词结果的集合交集除以两侧词数乘积的平方根，阈值 0.65。其余跳过。决策不调用模型，也不读标准答案。", "- 盲答直接走记忆查询，不看聊天记录和标准答案。历史问题显式开启历史查询。每组 90 次独立答题，抽查 20 个主题页。DeepEval 用独立评审模型盲评，每项一次，0.8 通过。每组 4 个校准题均通过。","- 线上提取在三组中独立进行，模型输出及原生后台刷新次数会波动。固定策略和按需策略均是本次实验设置，没有改变正式服务配置。","");
report.push("## 复现这组试验","", "在项目根目录运行下面的命令。需要配置本地服务和真实模型，写入与问答会产生费用。建议使用新的报告目录，防止与以前的试验混用。","","```sh",
  'dir="reports/dreaming-abc-$(bun -e \'console.log(crypto.randomUUID())\')"',
  'for arm in A B C; do',
  '  (bun scripts/eval-season.ts "$dir" "$arm" --live --write && bun scripts/season-qa.ts "$dir" "$arm" --live --qa) &',
  'done', 'wait', 'bun scripts/season-report.ts "$dir" && for arm in A B C; do',
  '  bun scripts/eval-season.ts "$dir" "$arm" --live --clean', 'done', '```', "",
  "仅查看已生成的报告不需要连接模型。每组目录下的 progress.json 保存触发原因，usage.json 保存每一笔模型用量，answers.json 保存问答和检索证据，judgments.jsonl 保存盲评记录。","");
await Bun.write(base+"/dialogue.md",["# 500 轮对话","","每条发言后助手固定确认“好的。”","",...dialogue.map(t=>t.number+". 第 "+t.day+" 天　"+t.text)].join("\n")+"\n");
await Bun.write(base+"/comparison.json",JSON.stringify({results,pairs},null,2));
const notes=Bun.file(base+"/notes.md");
if(await notes.exists())report.splice(1,0,"",(await notes.text()).trim(),"");
await Bun.write(base+"/report.md",report.join("\n")+"\n");
console.log(report.slice(0,10).join("\n"),"\n"+base+"/report.md");
