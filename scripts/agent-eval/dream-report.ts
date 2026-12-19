import { anchors } from "./judge";
import type { Verdict } from "./judge";
import { budget, pricesSchema } from "./metrics";
import { evaluationCurrency } from "./regression";
import type { Usage } from "./runtime";

export type DreamCall = Usage & { phase: string; kind: string; model: string };
const row = (...values: unknown[]) => "|" + values.map(v => v ?? "未上报").join("|") + "|";

export async function report(dir: string) {
  const currency = evaluationCurrency();
  const prices = pricesSchema.parse(JSON.parse(process.env.EVAL_PRICES_JSON || "{}"));
  const { calls, config, trial, online }: { calls: DreamCall[]; config: unknown; trial?: string; online?: number } = await Bun.file(dir + "/usage.json").json();
  const stages = ["原始", "日常", "深度"];
  const scores = [];
  const meta = await Bun.file(dir + "/trial.json").json().catch(() => ({}));
  const results = await Bun.file(dir + "/stages.json").json();
  const cards = await Bun.file(dir + "/cards.json").json() as { key: string; kind: string }[];
  const verdicts: Verdict[] = (await Bun.file(dir + "/judgments.jsonl").text()).split("\n").filter(Boolean).map(l => JSON.parse(l));
  const judged = new Set(verdicts.map(v => v.key));
  const missingJudgeUsage = verdicts.filter(v => !v.usage?.length).length + cards.filter(c => !judged.has(c.key)).length;
  for (const v of verdicts) for (const u of v.usage ?? []) calls.push({ phase: "评分", kind: "DeepEval", model: v.model,
    input: u.prompt_tokens, output: u.completion_tokens, cached: u.prompt_tokens_details?.cached_tokens });
  const calibrated = anchors.every(a => {
    const score = verdicts.find(v => v.key === a.key)?.score;
    return score !== undefined && (score >= 0.8) === a.anchor;
  });
  const questions = results["原始"].answers.length;
  const pages = cards.filter(c => c.kind === "Fidelity").length / stages.length;
  const lines = ["# Dreaming 同题对照 · " + (trial === "replay" ? "长聊固定事实重放" : trial === "long" ? "长对话组" : "原题组") + "\n", (trial === "replay" ? "复用 50 轮长聊在整理前提取的 42 条原始事实、主题及来源归属，Hindsight 重新生成结论和页面。" : trial === "long" ? "使用真实 Hindsight 和模型，全部 " + online + " 轮按原始顺序经过在线提取，助手固定回复好的。没有预置事实和主题。" : "使用真实 Hindsight 和模型，人工预埋错分、分散、漏记和旧预算。最后 " + (online ?? 1) + " 轮经在线主题提取。") + "顺序是原始、日常、再深度。每阶段重新检索，答题模型看不到答案和之前的对话。历史问题显式打开历史查询。", "",
    "DeepEval GEval 评分模型 " + (verdicts[0]?.model ?? "未知") + "。通过线 0.8，四条校准" + (calibrated ? "通过。" : "异常。"), "",
    "|阶段|结构检查|关键词命中|回答通过|页面通过|综合均分|整理耗时|","|---|---|---|---|---|---|---|"];
  for (const stage of stages) {
    const vs = verdicts.filter(v => v.key.startsWith(stage + "/"));
    const pass = (kind: string) => vs.filter(v => v.kind === kind && (v.score ?? 0) >= 0.8).length;
    const data = results[stage];
    scores.push({stage,structure:Object.values(data.structural).filter(Boolean).length,checks:Object.keys(data.structural).length,
      qa:pass("MemoryQA"),questions,pg:pass("Fidelity"),pages,seconds:data.seconds??0});
    lines.push(row(stage, Object.values(data.structural).filter(Boolean).length + "/" + Object.keys(data.structural).length,
      data.answers.filter((a: { match: boolean }) => a.match).length + "/" + questions, pass("MemoryQA") + "/" + questions,
      pass("Fidelity") + "/" + pages, (vs.reduce((s,v) => s + (v.score ?? 0),0)/(questions + pages)).toFixed(3), data.seconds ? data.seconds.toFixed(1) + " 秒" : "—"));
  }
  const passed = (name: string, i: number) => (verdicts.find(v => v.key === name + "/qa/" + i)?.score ?? 0) >= 0.8;
  if (stages.every(stage => results[stage].audit)) {
    lines.push("", "## 证据与内部编号", "",
      (meta.burst ? "全部消息在同一分钟内，每秒一条。" : "") +
      (meta.ordered ? "按会话内先后次序生成当前状态页，本次保留旧事实，关闭替换、去重、过期和降权。" : "") +
      "下表按含内部编号的条目数计。回答评分和关键词均通过才计入双通过。检索为空时直接说明无法核实，跳过答题模型。", "",
      "|阶段|原始页含编号|清理后含编号|检索含编号|回答含编号|空检索|双通过|", "|---|---|---|---|---|---|---|");
    for (const stage of stages) {
      const { pages, answers, audit } = results[stage];
      const joint = answers.filter((a: { match: boolean }, i: number) => a.match && passed(stage, i)).length;
      lines.push(row(stage, audit.raw + "/" + pages.length, audit.pages + "/" + pages.length, audit.recall + "/" + questions,
        audit.answers + "/" + questions, audit.empty + "/" + questions, joint + "/" + questions));
    }
  }
  lines.push("", "## 哪些答案发生了变化", "", "以整理前逐题对比，已答对的题变错也会单独列出。");
  for (const name of stages.slice(1)) {
    const ids = Array.from({ length: questions }, (_, i) => i);
    const improved = ids.filter(i => !passed(stages[0], i) && passed(name, i));
    const lost = ids.filter(i => passed(stages[0], i) && !passed(name, i));
    lines.push("", name + "后新增答对 " + improved.length + " 题，原本答对但退步 " + lost.length + " 题。");
    for (const i of [...improved, ...lost]) lines.push("", "- " + (passed(name, i) ? "改善 " : "退步 ") + results[name].answers[i].question);
  }
  const label = (call: DreamCall) => call.phase + " · " +
    (call.kind === "HS rerank" ? "重排" : call.kind.startsWith("HS ") ? "HS" : call.kind);
  const costs = [...new Set(calls.map(label))].flatMap(phase => {
    const stage = calls.filter(c => label(c) === phase);
    return [...new Set(stage.map(c => c.model))].map(model => {
      const rows = stage.filter(c => c.model === model);
      const b = budget(rows, model, prices);
      const cost = b.example ? null : b.cost;
      return { phase, ...b, prices: b.example ? null : b.prices, cost, estimate: cost };
    });
  });
  lines.push("", "## 整理前后", "", "结构检查依据存储的事实与归属判定。问答和页面另由模型评分，页面按来源消息编号选取。脚本直接调用召回，未测对话模型能否自主选对工具。", "",
    "|检查|原始|日常|深度|", "|---|---|---|---|");
  for (const name of Object.keys(results["原始"].structural)) {
    lines.push(row(name, ...stages.map(stage => results[stage].structural[name] ? "通过" : "未通过")));
  }
  const sum = (prefix: string) => {
    const items = costs.filter(c => c.phase.startsWith(prefix));
    if (!items.length) return { tokens: "—", amount: "—" };
    return { tokens: items.every(c => c.tokens !== null) ? items.reduce((s, c) => s + c.tokens!, 0) : "未知",
      amount: items.every(c => c.cost !== null) ? items.reduce((s, c) => s + c.cost!, 0).toFixed(5) : "未知" };
  };
  lines.push("", "## 花费对比", "", "整理量包含模型输入、输出及向量化。每阶段问答量包含相同的 " + questions + " 道题。日常和深度按顺序执行，深度一列是额外开销。", "",
    "|阶段|整理用量|整理估算 " + currency + "|问答用量|问答估算 " + currency + "|", "|---|---|---|---|---|");
  for (const stage of stages) {
    const dream = sum(stage + " · "), qa = sum(stage + "问答");
    lines.push(row(stage, dream.tokens, dream.amount, qa.tokens, qa.amount));
  }
  const total = sum("").amount;
  lines.push("", missingJudgeUsage || total === "未知" || total === "—"
    ? "用量或单价不完整，无法估算全部费用。" + (missingJudgeUsage ? "有 " + missingJudgeUsage + " 条评分没有用量记录。" : "")
    : "本轮已记录的造数、整理、问答和裁判共估算 " + total + " " + currency + "。");
  lines.push("", "## 实测用量", "", "输入含缓存。按 EVAL_PRICES_JSON 的同币种单价估算。未配置单价或缺少用量时保留未知。向量和重排只计 Hindsight 已上报的调用。", "",
    "|阶段|模型|调用|输入|输出|缓存|估算 " + currency + "|","|---|---|---|---|---|---|---|");
  for (const c of costs) lines.push(row(c.phase, c.model, c.count, c.input, c.output, c.cached,
    c.example ? "未定价" : c.cost?.toFixed(5) ?? "未知"));
  for (const [i, answer] of results["原始"].answers.entries()) {
    lines.push("", "### " + answer.question);
    for (const stage of stages) lines.push("", stage + "（" + (verdicts.find(v => v.key === stage + "/qa/" + i)?.score ?? "缺分") + "） " + results[stage].answers[i].text);
  }
  lines.push("", "## 未通过项");
  for (const v of verdicts.filter(v => !v.key.startsWith("anchor") && (v.score ?? 0) < 0.8)) lines.push("", v.key + " " + (v.reason ?? v.error));
  lines.push("", "## 各阶段主题页正文（清理内部编号后）");
  for (const stage of stages) {
    lines.push("", "### " + stage);
    for (const page of results[stage].pages) lines.push("", "**" + page.title + "**", "",
      String(page.body || "（空页）").trim().split("\n").map(line => "> " + line).join("\n"));
  }
  const parent=process.env.AGENT_EVAL_OUTPUT;
  if (parent) await Bun.write(parent + "/live-dream.json", JSON.stringify({ dir, scores, calibrated, calls, currency, missingJudgeUsage }, null, 2));
  await Bun.write(dir + "/metrics.json", JSON.stringify({ config, costs, calls, calibrated, currency, missingJudgeUsage }, null, 2));
  await Bun.write(dir + "/report.md", lines.join("\n") + "\n");
  console.log(lines.slice(0,10).join("\n"), dir + "/report.md");
  if (!calibrated || verdicts.length !== (questions + pages) * stages.length + anchors.length || verdicts.some(v => v.score === undefined) ||
    !calls.some(c => c.kind.startsWith("HS "))) process.exitCode = 1;
}
