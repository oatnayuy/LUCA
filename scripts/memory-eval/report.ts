import { mkdir, writeFile } from "node:fs/promises";
import type { compare, replayPreferred } from "./compare";
import type { Trial } from "./service";
import type { Layers } from "./layers";
import type { Answers } from "./answer";
import { arms } from "./answer";
import { classify } from "./score";
import { probes } from "./probes";

export type Results = {
  runId: string; model: string; time: string; loadMs: number; settled: Awaited<ReturnType<Trial["settled"]>>;
  names: string[];
  preferred: Awaited<ReturnType<typeof replayPreferred>>;
  answers: Answers; groups: ReturnType<typeof classify>; layers: Layers; rawCount: number; comparison: Awaited<ReturnType<typeof compare>>;
};
const ratio = (n: number, total: number) => total ? n + "/" + total + "（" + (100 * n / total).toFixed(1) + "%）" : "无样本";
const cell = (value: string) => value.replaceAll("|", "｜").replaceAll("\n", " ");
const names = ["长程", "主题", "动态", "关系", "全部"];
const section = (value: string | null) => "~~~text\n" + (value || "空") + "\n~~~";
const hit = (a: Answers[number], k: number) => a.complete > 0 && a.complete <= k;
export function markdown(data: Results) {
  const { groups: g, layers: l, answers, settled: { state: s, stable } } = data;
  const total = answers.length;
  const preferred = data.preferred;
  const better = preferred.filter((r, i) => r.correct && answers[i].guesses[3] !== answers[i].answer).length;
  const worse = preferred.filter((r, i) => !r.correct && answers[i].guesses[3] === answers[i].answer).length;
  const successes = (idx: number) => answers.filter(a => a.guesses[idx] === a.answer).length;
  const delays = answers.map(r => r.ms).sort((a, b) => a - b);
  const percentile = (p: number) => delays[Math.ceil(total * p) - 1];
  const helped = answers.filter(a => a.guesses[0] !== a.answer && a.guesses[3] === a.answer).length;
  const hurt = answers.filter(a => a.guesses[0] === a.answer && a.guesses[3] !== a.answer).length;
  const failures = answers.filter(a => a.guesses[3] !== a.answer);
  const ungrounded = answers.filter(a => !a.complete && a.guesses[3] === a.answer);
  const candidates = answers.filter((_, i) => probes[i].stale);
  const old = candidates.filter(a => a.stale && (!a.complete || a.stale < a.complete));
  const lines: string[] = [];
  const line = (...text: string[]) => lines.push(...text);
  line("# LUCABot 长期记忆评测", "", data.time + " · " + data.model + " · " + data.runId, "",
    "同一位合成用户在 2026-09-12 至 2026-12-12 的 500 轮对话，交错推进 10 个项目。另用两名合成用户检验长期记忆、短期窗口、共享偏好和临时会话的边界。", "",
    "## 先看结果", "",
    "- 给完整召回时答对 " + ratio(successes(3), total) + "，闭卷 " + ratio(successes(0), total) +
      "，直接给相关用户原话 " + ratio(successes(4), total) + "。",
    "- 相对闭卷，实际召回后有 " + helped + " 题从错变对，" + hurt + " 题从对变错。",
    "- 完整召回且证据匹配并答对 " + ratio(answers.filter(a => a.complete && a.guesses[3] === a.answer).length, total) +
      "。有 " + ungrounded.length + " 题答对但未匹配全部证据，可能猜对或换了说法。",
    "- 只启用整理结论优先的对照组答对 " + ratio(preferred.filter(r => r.correct).length, total) +
      "，其中命中证据且答对 " + ratio(preferred.filter(r => r.correct && r.complete).length, total) + "。当前运行时还会补充与问题匹配的关联来源。",
    "- 临时会话与夜间预压缩检查通过 " + ratio(l.probes.filter(p => p.pass).length, l.probes.length) + "。",
    "- 真实检索耗时中间值 " + percentile(0.5) + " 毫秒，95% 不超过 " + percentile(0.95) + " 毫秒。空结果 " + answers.filter(a => !a.rows.length).length + " 次。", "",
    "## 1. 写进去了什么", "",
    "批量写入用时 " + (data.loadMs / 1000).toFixed(1) + " 秒。服务记录 " + s.total_documents + " 份文档、" +
      data.rawCount + " 条原始事实、" + s.total_observations + " 条归纳结论。后台队列" + (stable ? "连续两次为空" : "等待超时，本次主题结果仅作快照") +
      "，待整理 " + s.pending_consolidation + "，整理失败 " + s.failed_consolidation + "，失败操作 " + s.failed_operations + "。", "",
    "## 2. 自动主题划分", "",
    "共 " + g.files.length + " 个末级主题。用来源编号回溯到标注的项目，能唯一归属的结论有 " + g.scored + " 条。" +
      g.mixed + " 条涉及多个项目，" + g.unknown + " 条为通用信息或无法追溯。后二者单列，不计入以下两项。", "",
    "- 不同项目有没有混在一起？每个主题只数其中最多的那个项目，合计占 " + ratio(g.pure, g.scored) + "。越高表示混入的其他项目越少。",
    "- 同一项目有没有散开？每个项目只数容纳它最多的那个主题，合计占 " + ratio(g.together, g.scored) + "。越高表示同一项目越集中。", "",
    "| 项目 | 结论数 | 分布在几个主题 | 最集中处 | 其中有几条 |", "|---|---:|---:|---|---:|");
  for (const p of g.perProject) line("| " + [p.name, p.total, p.buckets, p.total ? cell(p.primary ?? "") : "无", p.largest].join(" | ") + " |");
  line("", "### 每个末级主题里的项目组成", "", "| 自动主题 | 可追溯的项目与条数 | 多项目来源 | 其他 |", "|---|---|---:|---:|");
  for (const f of g.files) {
    const distribution = f.counts.map((count, i) => count ? g.perProject[i].name + " " + count : "").filter(Boolean);
    line("| " + [cell(f.title), distribution.join("、") || "无", f.mixed, f.unknown].join(" | ") + " |");
  }
  line("", "主题名来自 Hindsight。这里按项目评估，服务也可能按项目内子话题聚类。主题树不直接参与本次检索，不能凭这两个指标推断检索错误的原因。", "",
    "## 3. 正确事实排在第几条", "",
    "| 类别 | 原轮次提取完整 | 前 3 条 | 前 5 条 | 完整召回 |", "|---|---:|---:|---:|---:|");
  const select = (name: string) => answers.filter(a => name === "全部" || name === a.group);
  for (const name of names) {
    const rows = select(name);
    line("| " + name + " | " + [rows.filter(a => a.found.every(Boolean)).length, ...[3, 5, Infinity].map(k =>
      rows.filter(a => hit(a, k)).length)].map(n => ratio(n, rows.length)).join(" | ") + " |");
  }
  line("", "含新旧版本对照的题中，旧值或备选项先于完整目标证据出现的有 " + ratio(old.length, candidates.length) +
    "。旧值也可能出现在解释变更的句子中，这个数只表示干扰风险。", "",
    "### 保持题目不变，单独复查检索配置", "",
    "下表每行独立重新查询全部题目，只查证据，不让模型重新答题。最后两列证据数对比同一次返回在应用截断前后的差异。", "",
    "| 配置 | 单题平均条数 | 耗时中间值 | 前 5 条齐全 | 保留 2,000 字符后齐全 | 服务原始返回齐全 |", "|---|---:|---:|---:|---:|---:|");
  for (const r of data.comparison) {
    const times = r.perQuestion.map(p => p.ms).sort((a, b) => a - b);
    const mean = r.perQuestion.reduce((s, p) => s + p.rows, 0) / total;
    line("| " + [r.name, mean.toFixed(1), times[Math.ceil(total / 2) - 1] + " ms", r.top5, r.bounded, r.hits].join(" | ") + " |");
  }
  line("", "搜索量决定检索时查找候选的范围。tokens 是模型读入文本的计量单位。这里的长度限制包括日期和事实类型。检索对照按顺序串行测量，首次答题有四路并行，耗时不直接比较。", "",
    "## 4. 模型实际答对多少", "",
    "| 类别 | " + arms.join(" | ") + " |", "|---|---:|---:|---:|---:|---:|");
  for (const name of names) {
    const rows = select(name);
    line("| " + name + " | " + arms.map((_, j) => ratio(rows.filter(a => a.guesses[j] === a.answer).length, rows.length)).join(" | ") + " |");
  }
  line("", "### 对照组仅使用整理结论优先", "",
    "仅开启 `prefer_observations: true`，保留低搜索量、900 tokens 和 2,000 字符的限制，重新检索后用同一个模型逐题作答。相对当前配置，" +
    better + " 题从错变对，" + worse + " 题从对变错。对照组不带关联来源。", "",
    "| 类别 | 当前答对 | 优先结论答对 | 优先结论证据齐全 | 优先结论证据齐全且答对 |","|---|---:|---:|---:|---:|");
  for (const name of names) {
    const rows = select(name);
    const test = preferred.filter((_, i) => name === "全部" || answers[i].group === name);
    line("| " + name + " | " + [rows.filter(a => a.guesses[3] === a.answer).length, test.filter(r => r.correct).length,
      test.filter(r => r.complete).length, test.filter(r => r.complete && r.correct).length].map(n => ratio(n, rows.length)).join(" | ") + " |");
  }
  line("", "此轮与检索配置对照分别请求，排序可能有波动。下列是错题或证据不全的题。", "");
  for (const [i, r] of preferred.entries()) {
    if (r.correct && r.complete) continue;
    line("- " + r.question + " " + (r.correct ? "答对" : "答错") + "，应选 " + answers[i].answer + "，实际选 " + r.guess +
      (r.complete ? "，匹配到全部证据。" : "，未匹配全部证据。"));
  }
  const namesake = answers.findIndex(a => a.question.includes("小橘的陈晨"));
  if (namesake >= 0) {
    const row = preferred[namesake];
    line("", "### 同名人物核验", "",
      "读书会的小橘是大学室友，摄影展的小鹿是前同事。两人都叫陈晨。优先结论时，这道题的实际输入" +
        (row.rows.some(r => r.includes("室友")) ? "出现了“室友”" : "没有出现“室友”") +
        "。以下是测试库中包含陈晨、昵称或室友的归纳结论，可与逐题记录核对。", "",
      section(data.names.join("\n")));
  }
  line("", "### 当前配置下的错题", "");
  if (!failures.length) line("本轮无错题。");
  for (const a of failures) {
    const label = !a.found.every(Boolean) ? "原始证据未全部匹配" : !a.complete ? "召回证据未全部匹配" : "证据匹配，回答仍出错";
    line("- " + a.question + " 应选 " + a.answer + "，实际选 " + a.guesses[3] + "。" + label + "。");
  }
  line("", "## 5. 分层记忆与夜间预压缩", "");
  for (const p of l.probes) line("- " + (p.pass ? "通过" : "**未通过**") + " · " + p.name);
  line("", "通过主题提取两次更新回复偏好，检查预压缩不会覆盖新值。仅将巡检时钟前移 5 小时，实际调用一次 runIdleCompaction。", "",
    "旧房间偏好 " + (l.original || "空"), "", "在线更新 " + (l.online || "空"), "", "整理后新房间偏好 " + (l.refreshed || "空"), "",
    "主会话窗口从 " + l.before + " 条消息变成 " + l.after + " 条。以下为摘要及刷新后的主会话快照。", "", section(l.summary), "", section(l.snapshot), "",
    "## 读数边界", "",
    "- 这是自建中文四选一小样本。用固定模板生成大量相近的干扰对话，项目名反复出现，回复为固定确认语。按时间批量提交，每轮单独保留原始时间和文档编号。没有等待三个月或让模型生成 500 条回复。历史组未逐轮刷新共享偏好。",
    "- 题目与答案不会写入记忆。五种输入分别独立调用相同模型，前 3、5 条取自同一次实际召回。闭卷也要猜。直接给原话组只给相关轮次，展示题目本身的难度。",
    "- 检索走运行时 memory.recall。主结果上限 900 tokens，来源单独限制，合并后最多 2,000 字符。归因看原始轮次及同一条事实内的关键词，不保证语义等价，改述和否定都可能产生偏差。",
    "- 第五组在单独用户上走真实写入、数据库、缓存、组装和夜间预压缩。没有测试客户端、自动话题路由、逐主题压缩或三个月真实过期删除。", "",
    "## 逐题核验", "");
  for (const [i, a] of answers.entries()) {
    line("### " + (i + 1) + ". " + a.question, "", a.options.replaceAll("\n", " / "), "",
      "正解 " + a.answer + "。 " + arms.map((k, j) => k + " " + a.guesses[j]).join(" · "), "",
      "原始轮次 " + a.turns.join("、") + "，各项证据首次出现排名 " + a.ranks.map(n => n || "未匹配").join("、") + "。", "",
      section(a.oracle), "", "按原轮次找到的事实", "", section(a.found.map(x => x || "未匹配").join("\n")), "",
      "整理结论优先选 " + preferred[i].guess + "，各项证据排名 " + preferred[i].ranks.map(n => n || "未匹配").join("、") + "。", "",
      "当前配置召回（" + a.ms + " 毫秒）", "", section(a.rows.map((v, n) => (n + 1) + ". " + v).join("\n")), "",
      "<details><summary>展开整理结论优先的实际召回</summary>", "",
      section(preferred[i].rows.map((v, n) => (n + 1) + ". " + v).join("\n")), "", "</details>", "");
  }
  return lines.join("\n");
}

export async function save(data: Results) {
  await mkdir("reports", { recursive: true });
  const path = "reports/memory-" + data.runId;
  await writeFile(path + ".json", JSON.stringify(data, null, 2) + "\n");
  await writeFile(path + ".md", markdown(data));
  console.log("已保存", path + ".md");
}
