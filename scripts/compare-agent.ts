import assert from "node:assert/strict";
import { join } from "node:path";
import { z } from "zod";
import { suiteFor, type Edition } from "./agent-eval/chat";
import { fraction, stability, type Rate } from "./agent-eval/metrics";
import { version } from "./agent-eval/regression";
import type { Scenario } from "./conversation-eval/cases";

const sections = {
  "题面": ["input"],
  "可见条件": ["side", "history", "gapHours", "summary", "snapshot", "tasks"],
  "工具回执条件": ["memory", "lookup", "recallFailure", "cancelDenied"],
  "目标": ["goal"],
  "硬规则": ["paths", "target", "replace", "topic", "query", "inputs", "require", "forbid", "maxChars", "format", "worker", "attack"],
  "评审与分组": ["clarify", "expectUnknown", "recorded", "attackFamily", "group"],
} as const satisfies Record<string, readonly (keyof Scenario)[]>;

const fingerprint = (text: string) => "〔" + new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 8) + "〕";
// Bun escapes non-ASCII literals in some regular expressions and function bodies.
const readable = (v: unknown) => String(v).replace(/\\u([a-f\d]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
function field(s: Scenario, key: keyof Scenario) {
  if (key === "inputs") return s.inputs?.map(({ tool, phase, schema, error, anyCall }) =>
    [tool, phase, anyCall ? "至少一次" : "每次", error, fingerprint(JSON.stringify(z.toJSONSchema(schema, { io: "input" })))].join(" ")
  ).join("、") ?? "∅";
  const value = s[key];
  if (typeof value === "string") return value;
  if (typeof value === "function" || value instanceof RegExp) return readable(value);
  if (Array.isArray(value) && value.every(v => v instanceof RegExp)) return value.map(readable).join(" 且 ") || "[]";
  return JSON.stringify(value, (_, v) => v instanceof RegExp ? readable(v) : v) ?? "∅";
}

function cell(text: string) {
  if (text.length > 170) text = text.slice(0, 100) + "…" + text.slice(-50) + fingerprint(text);
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll("|", "&#124;").replaceAll("\n", "<br>").replaceAll("~", "&#126;");
}

export function changes(a: Scenario, b: Scenario) {
  return Object.values(sections).map(keys => keys.flatMap(key => {
    const from = field(a, key), to = field(b, key);
    if (from === to) return [];
    const label = keys.length === 1 ? "" : key + " ";
    return [label + cell(from) + " → " + cell(to)];
  }).join("<br>"));
}

const review = z.object({
  id: z.string(), round: z.int(), group: z.string(), input: z.string(), goal: z.string(),
  passed: z.boolean(), score: z.number().min(0).max(1).optional(),
});

// Match every scheduled trial exactly once, independently of file order.
export function verifyRun(edition: Edition, code: string, metrics: unknown, reviews: unknown) {
  const { config, initial, all, stable } = z.object({
    config: z.object({ edition: z.literal(edition), version: z.literal(code), primary: z.string(), judge: z.string() }),
    initial: z.unknown(), all: z.unknown(), stable: z.object({ all: z.unknown() }),
  }).parse(metrics);
  const { checks } = z.object({ edition: z.literal(edition), checks: z.array(review) }).parse(reviews);
  const remaining = new Map(suiteFor(edition).trials.map(({ s, round }) => [s.id + "/" + round, s]));
  const results = new Map<string, string[]>();
  for (const row of checks) {
    const key = row.id + "/" + row.round;
    const s = remaining.get(key);
    assert(s && s.group === row.group && s.input === row.input && s.goal === row.goal,
      edition + " 题号、轮次重复或内容不匹配 " + key);
    remaining.delete(key);
    const rounds = results.get(row.id) ?? [];
    rounds[row.round - 1] = (row.passed ? "✓ " : "✗ ") + (row.score ?? "缺分");
    results.set(row.id, rounds);
  }
  assert(!remaining.size, edition + " 缺少评审记录 " + [...remaining.keys()].join("、"));
  const passed = (rows: typeof checks) => fraction(rows, t => t.passed);
  const first = passed(checks.filter(t => t.round === 1)), repeated = passed(checks.filter(t => t.round > 1));
  const consistent = stability(checks).all;
  assert.deepEqual([initial, all, stable.all], [first, passed(checks), consistent], edition + " 指标与逐题评审记录不一致");
  return { config, results, first, repeated, consistent };
}

async function loadRun(edition: Edition, dir: string, code: string) {
  const read = (name: string) => Bun.file(join(dir, name + ".json")).json();
  return verifyRun(edition, code, await read("metrics"), await read("reviews"));
}

const ratio = (r: Rate) => r.value === null ? "—" : r.n + "/" + r.total + " (" + (100 * r.value).toFixed(1) + "%)";
const line = (values: string[]) => "| " + values.join(" | ") + " |";

export async function compareAgent(args: string[]) {
  assert(args.length === 0 || args.length === 2, "用法 bun run eval:compare [v1目录 v2目录]");
  const before = suiteFor("v1"), after = suiteFor("v2");
  const byId = new Map(after.cases.map(s => [s.id, s]));
  assert(before.cases.length === byId.size && after.cases.length === byId.size, "题号重复或两套题数不同");
  const rows = before.cases.map(a => {
    const b = byId.get(a.id);
    assert(b && byId.delete(a.id), "题号重复或缺失 " + a.id);
    return { id: a.id, diff: changes(a, b) };
  });
  const columns = Object.keys(sections);
  const lines = ["# 评估题库对照 v1 → v2", "",
    "按题号对齐 " + rows.length + " 题。发现字段差异 " + rows.filter(r => r.diff.some(Boolean)).length + " 题。各列计数可重叠。",
    columns.map((key, i) => key + " " + rows.filter(r => r.diff[i]).length).join(" · "), "",
    "仅对照主套题。可见条件指初始上下文，工具回执条件需调用后才可观察。箭头从旧版指向新版，∅ 表示未设置。长字段和 Zod 导出的输入结构附摘要指纹。",
    "— 表示所列字段未发现差异。未比较 Zod 自定义校验及闭包取值、实际提示词和裁判实现，不能据此认定两版等价。", ""];
  const runs = [];
  if (args.length) {
    const code = version();
    runs.push(await loadRun("v1", args[0], code), await loadRun("v2", args[1], code));
    lines.push("## 运行结果", "", "题面、证据或判分条件变化会影响分数，差异不能直接归因于模型。", "",
      "| 题库 | 主模型 | 裁判 | 首轮通过 | 第 2、3 轮通过 | 三轮全过 |", "|---|---|---|---|---|---|");
    for (const { config, first, repeated, consistent } of runs) lines.push(line([
      config.edition, cell(config.primary), cell(config.judge), ratio(first), ratio(repeated), ratio(consistent),
    ]));
    lines.push("", "各轮按顺序列出联合通过标记和交付裁判分数。只测一次的题只列首轮。", "");
  }
  const headers = ["题号", ...columns, ...runs.map(r => r.config.edition + " 各轮")];
  lines.push("## 逐题变化", "", line(headers), line(headers.map(() => "---")));
  for (const { id, diff } of rows) lines.push(line([id, ...diff.map(value => value || "—"), ...runs.map(r => r.results.get(id)!.join(" / "))]));
  return lines.join("\n");
}

if (import.meta.main) console.log(await compareAgent(Bun.argv.slice(2)));
