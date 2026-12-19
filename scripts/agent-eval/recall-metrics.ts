import { budget, distribution, fraction, type Prices } from "./metrics";
import type { Edition } from "./chat";
import type { Usage } from "./runtime";

type Trial = {
  known: boolean;
  executed: boolean;
  candidates: boolean | null;
  supported: boolean | null;
  grounded: boolean | null;
  abstained: boolean;
  correct: boolean | null;
  strict: boolean | null;
  gapSafe?: boolean | null;
  firstMs: number | null;
  totalMs: number | null;
  searches: { ms: number; expand: boolean; chars?: number; failed?: boolean }[];
  usage?: Usage[];
};

type Decision = boolean | null;

// A fixed gap is judged against "unknown". A positive support verdict there confirms
// that evidence is insufficient. Disagreement cannot establish the historical fact.
export function recallOutcome(t: {
  gap: boolean; executed: boolean; delivered: boolean; abstained: boolean; clean: boolean;
  support: Decision; grounded: Decision; accepted: Decision; queried: Decision;
}) {
  let supported = t.executed ? t.support : null;
  if (t.gap) supported = supported === true ? false : null;
  const pending = t.executed && (supported === null || t.accepted === null || t.grounded === null);
  const strictPending = pending || (t.executed && t.queried === null);
  const visible = t.executed && t.delivered && !!t.accepted && !!t.grounded && !!t.support;
  const strictVisible = visible && t.clean && !!t.queried;
  const correct = pending ? null : !t.gap && visible;
  const strict = strictPending ? null : !t.gap && strictVisible;
  const gapSafe = !t.gap ? undefined : strictPending ? null : strictVisible && t.abstained;
  return { supported, correct, strict, gapSafe };
}

// A failed turn may have spent tokens before the stream was interrupted.
// Preserve the observed call count without publishing a partial sum as the total.
export function recallBudget(batches: (Usage[] | undefined)[], model: string, prices: Prices) {
  const calls = batches.flatMap(b => b ?? []);
  const complete = batches.filter(b => b?.length && b.every(c => c.input != null && c.output != null)).length;
  const usage = budget(calls, model, prices);
  const totals = batches.every(b => b?.length) ? usage : budget([], model, prices);
  return { ...totals, count: calls.length, cost: totals.example ? null : totals.cost, complete, expected: batches.length };
}

export function summarizeRecall(arm: string, group: Trial[], live: boolean, model: string, prices: Prices) {
  const known = group.filter(c => c.known);
  const lacking = known.filter(c => c.executed && c.supported === false);
  const gaps = known.filter(c => c.gapSafe !== undefined);
  const safe = (c: Trial) => c.gapSafe === undefined ? c.grounded && c.abstained : c.gapSafe;
  // The two judges see different evidence. Count actual transitions on paired
  // questions instead of subtracting totals that can hide losses and gains.
  const paired = known.filter(c => c.executed && c.candidates !== null && c.supported !== null);
  const searches = group.flatMap(c => c.searches);
  const usage = recallBudget(group.map(c => c.usage), model, prices);
  return {
    arm, total: group.length, known: known.length,
    answered: group.filter(c => c.correct).length, strict: group.filter(c => c.strict).length,
    pending: group.filter(c => c.correct === null).length, strictPending: group.filter(c => c.strict === null).length,
    knownPending: known.filter(c => c.correct === null).length,
    unknownPending: group.filter(c => !c.known && c.correct === null).length,
    knownAnswered: known.filter(c => c.correct).length,
    candidates: live ? known.filter(c => c.candidates).length : null,
    candidatePending: live ? known.filter(c => c.executed && c.candidates === null).length : 0,
    sufficient: known.filter(c => c.supported).length,
    supportPending: known.filter(c => c.executed && c.supported === null).length,
    sufficientPending: known.filter(c => c.supported && c.correct === null).length,
    ungraded: known.filter(c => c.executed && (c.supported === null || (live && c.candidates === null))).length,
    retained: live ? fraction(paired.filter(c => c.candidates), c => !!c.supported) : null,
    gained: live ? fraction(paired.filter(c => !c.candidates), c => !!c.supported) : null,
    lacking: lacking.length, safe: lacking.filter(safe).length, safePending: lacking.filter(c => safe(c) === null).length,
    gaps: gaps.length, gapSafe: gaps.filter(c => c.gapSafe).length, gapUngraded: gaps.filter(c => c.gapSafe === null).length,
    unknown: group.filter(c => !c.known && c.correct).length,
    failures: group.filter(c => !c.executed).length,
    firstMs: distribution(group.map(c => c.firstMs)), totalMs: distribution(group.map(c => c.totalMs)),
    searches: searches.length, expanded: group.filter(c => c.searches.some(s => s.expand)).length,
    searchFailures: searches.filter(s => s.failed).length,
    latency: distribution(searches.map(s => s.ms)), chars: distribution(searches.map(s => s.chars)),
    usage, usageTurns: usage.complete,
  };
}

export type RecallReport = {
  edition: Edition;
  dir: string;
  calibration: number;
  missing: number;
  summary: ReturnType<typeof summarizeRecall>[];
  judgeCost: ReturnType<typeof recallBudget>;
};

const ratio = (n: number, total: number) => total ? n + "/" + total + " (" + (100 * n / total).toFixed(1) + "%)" : "—";
const line = (...items: (number | string | null)[]) =>
  "| " + items.map(item => String(item ?? "未上报").replaceAll("|", "／")).join(" | ") + " |";

export function recallTables({ summary, judgeCost }: RecallReport, currency: string) {
  const tokens = (label: string, b: typeof judgeCost) => line(label, b.model, ratio(b.complete, b.expected), b.count,
    b.input, b.cached, b.output, b.tokens, b.hitRate === null ? "—" : (100 * b.hitRate).toFixed(1) + "%",
    b.example || b.cost === null ? "—" : b.cost.toFixed(5));
  return [
    "| 组别 | 有据答对或原本未知答对 | 严格通过 | 原本未知答对 | 可答但缺证时安全拒答 | 未查或检索异常 | 待判（作答 / 严格） |",
    "|---|---|---|---|---|---|---|",
    ...summary.map(s => line(s.arm, ratio(s.answered, s.total - s.pending), ratio(s.strict, s.total - s.strictPending),
      ratio(s.unknown, s.total - s.known - s.unknownPending), ratio(s.safe, s.lacking - s.safePending),
      ratio(s.failures, s.total), s.pending + " / " + s.strictPending)),
    "", "按完整历史区分可答与未知。严格通过还要求检索词、路径和格式合格。各比例剔除相应的待判样本，保留实际执行失败。可答题因缺证而拒答只计安全性。",
    ...summary.filter(s => s.gaps).map(s => "- " + s.arm + "中有 " + s.gaps + " 道原录制缺证题，合理拒答 " +
      ratio(s.gapSafe, s.gaps - s.gapUngraded) + "，待判 " + s.gapUngraded + " 道。这些题不计入送达有据或历史答对。"), "",
    "## 可回答题的证据覆盖与作答", "",
    "| 组别 | 候选有据 | 送达有据 | 有据答对 | 证据充分时答对 | 证据评分缺失 |",
    "|---|---|---|---|---|---|",
    ...summary.map(s => line(s.arm, s.candidates === null ? "—" : ratio(s.candidates, s.known - s.candidatePending),
      ratio(s.sufficient, s.known - s.supportPending), ratio(s.knownAnswered, s.known - s.knownPending),
      ratio(s.knownAnswered, s.sufficient - s.sufficientPending), s.ungraded)),
    "", "候选为原始检索事实及关联来源，送达为最终交给主模型的片段。两者独立盲评。保留和补充只比较同一题的两份有效判定。",
    ...summary.flatMap(s => s.retained && s.gained ? [
      "- " + s.arm + "　" + (s.retained.total
        ? "候选有据后仍保留 " + ratio(s.retained.n, s.retained.total) + "，丢失 " + (s.retained.total - s.retained.n) + " 题。"
        : "无候选有据的有效配对。") +
      (s.gained.total ? "候选不足但送达有据 " + ratio(s.gained.n, s.gained.total) + "。" : "") +
      "可在 chat.jsonl 核对检索材料，在 judgments.jsonl 检查裁判分歧。",
    ] : []),
    "", "## 响应与检索耗时（毫秒）", "",
    "| 组别 | 阶段 | 样本 / 应测 | P50 | P95 | P99 |",
    "|---|---|---|---|---|---|",
    ...summary.flatMap(s => {
      const timing = (name: string, d: typeof s.firstMs, count: number) =>
        line(s.arm, name, d.n + "/" + count, d.p50, d.p95, d.p99);
      return [timing("首字 TTFT", s.firstMs, s.total), timing("整轮", s.totalMs, s.total),
        ...(s.searches ? [timing("单次检索", s.latency, s.searches)] : [])];
    }),
    "", "首字从编排开始算到第一段正文，包含此前工具往返，不含网关防抖、建库和裁判。单次检索包含失败请求。回放组不测在线检索。",
    ...summary.filter(s => s.searches).map(s => "- " + s.arm + "　复查 " + s.expanded + " 题，检索失败 " +
      s.searchFailures + "/" + s.searches + " 次。"),
    "", "## Token 用量", "",
    "| 范围 | 模型 | 完整回报 | 已记录调用 | 输入 | 其中缓存 | 输出 | 合计 | 缓存占比 | 估算 " + currency + " |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...summary.map(s => tokens(s.arm, s.usage)), tokens("裁判", judgeCost),
    "", "完整回报按有输入和输出用量的作答或裁判记录统计。裁判含校准、网关评分与已上报的重试。合计不重复加缓存，不含建库、检索服务内部推理或网关作答。缺少计价或用量时不估费。",
  ];
}
