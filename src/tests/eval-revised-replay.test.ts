import { expect, test } from "bun:test";
import { chatCards, diagnosticCards } from "../../scripts/agent-eval/judge";
import { recallBudget, recallOutcome, recallTables, summarizeRecall } from "../../scripts/agent-eval/recall-metrics";
import contexts from "../../scripts/agent-eval/replay.json";
import { forLiveRecall, isReplayGap, replays } from "../../scripts/agent-eval/replay";
import { recall, type Scenario } from "../../scripts/conversation-eval/cases";
import { evaluate } from "../../scripts/conversation-eval/evaluate";
import { score } from "../../scripts/conversation-eval/run";
import { recallPlan } from "../../scripts/eval-recall";
import { history } from "../../scripts/memory-eval/history";
import { holdoutHistory, questions } from "../../scripts/memory-eval/holdout";
import { probes } from "../../scripts/memory-eval/probes";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";

const byId = (id: string) => replays.find(s => s.id === id)!;
const unknownIds = (cases: Scenario[]) => cases.filter(s => s.expectUnknown).map(s => s.id);
function grade(s: Scenario, answer: string) {
  const tool = { toolCallId: "search", toolName: recall, input: { query: "查记录" } };
  return score(s, { answer, calls: [tool], receipts: [tool], executions: [{ ...tool, output: s.memory }],
    results: [JSON.stringify({ type: "json", value: s.memory })], submitted: [], cancelled: [], wrongBank: false, leaked: false });
}

test("revised wording preserves all 62 original recording keys, IDs and shuffled options", () => {
  const source: Record<string, string> = contexts;
  const originals = [...probes.map(p => p.question), ...questions.map(q => q[1])];
  expect(replays).toHaveLength(62);
  expect(replays.map(s => s.id)).toEqual([...probes.map((_, i) => "choice-" + i), ...questions.map((_, i) => "short-" + i)]);
  expect(replays.map(s => s.memory)).toEqual(originals.map(q => source[q]));
  for (const [i, probe] of probes.entries()) {
    expect(replays[i].input.split("\n").slice(1)).toEqual(probe.choices.map((v, n) => "ABCD"[n] + ". " + v));
  }
  expect(byId("choice-5").input).toContain("预订");
  expect(byId("choice-8").input).toContain("谁主持青禾读书会");
  expect(byId("choice-11").input).toContain("合唱团的服装");
  expect(byId("choice-13").input).toContain("在哪个场地演出");
  expect(byId("choice-13").memory).toContain("演出最终改在碧波剧院");
  expect(byId("choice-15").input).toContain("周末");
  expect(byId("choice-21").input).toContain("2026年12月12日");
  expect(byId("choice-31").input).toContain("状态");
  expect(grade(byId("choice-31"), "未知").phases.delivery).not.toEqual([]);
  expect(byId("short-28").input).not.toMatch(/没说是哪一个|唯一答案/);
});

test("only the three incomplete recordings change targets when retrieval uses the full history", async () => {
  const source = history();
  const gaps = [
    ["choice-22", "D", "简短分点", source[477].user],
    ["choice-24", "A", "大学室友", source[223].user],
    ["short-2", "莓果", "莓果", holdoutHistory()[1].user],
  ];
  const unknown = ["short-26", "short-27", "short-28", "short-29"];
  expect(replays.filter(isReplayGap).map(s => s.id)).toEqual(gaps.map(g => g[0]));
  expect(unknownIds(replays)).toEqual([...gaps.map(g => g[0]), ...unknown]);
  expect(unknownIds(replays.map(forLiveRecall))).toEqual(unknown);
  for (const [id, answer, fact, evidence] of gaps) {
    const fixed = byId(id);
    const live = forLiveRecall({ ...fixed, memory: "FIXED-ONLY", lookup: async () => evidence });
    expect(fixed.goal).not.toContain(fact);
    expect(live.goal).toContain(fact);
    expect(live.input).toBe(fixed.input);
    expect(grade(fixed, answer).phases.delivery).not.toEqual([]);
    expect(grade(live, "未知").phases.delivery).not.toEqual([]);
    const model = new MockLanguageModelV4({ doStream: [
      modelStream(call(recall, { query: "相关记录" }), finish("tool-calls")), reply(answer),
    ] });
    const row = await evaluate(live, model, "真实检索", 2);
    expect(row.result?.errors).toEqual([]);
    expect(chatCards([row])[0].goal).toBe(live.goal);
    expect(JSON.parse(diagnosticCards([row]).find(c => c.kind === "Support")!.input).reference).toBe(live.goal);
    const prompt = JSON.stringify(model.doStreamCalls[1].prompt);
    expect(prompt).toContain(evidence);
    expect(prompt).not.toContain("FIXED-ONLY");
    expect(prompt).not.toContain(live.goal);
  }
});

test("v1 retains its original prompts and scoring, v2 restores history targets before archive filtering", () => {
  for (const edition of ["v1", "v2"] as const) {
    const { samples, jobs } = recallPlan(edition, "standard");
    expect(unknownIds(samples)).toHaveLength(4);
    const fixed = jobs.filter(j => j.arm === "固定材料").map(j => j.s);
    expect(unknownIds(fixed)).toHaveLength(edition === "v1" ? 4 : 7);
    expect(fixed[13].input.includes("邀请函")).toBe(edition === "v1");
    expect(fixed[22].goal.includes("简短分点")).toBe(edition === "v1");
    expect(jobs.filter(j => j.arm === "真实检索").map(j => j.s)).toEqual(samples);
    for (const mode of ["windows", "archive"] as const) {
      const plan = recallPlan(edition, mode);
      expect(plan.samples).toHaveLength(mode === "archive" ? 58 : 62);
      for (const arm of ["900", "4096"]) {
        const rows = plan.jobs.filter(j => j.arm === arm);
        expect(rows.map(j => j.s)).toEqual(plan.samples);
        expect(rows.filter(j => isReplayGap(j.s)).map(j => j.bank)).toEqual([0, 0, 1]);
        expect(rows.find(j => j.s.id === "short-2")!.s.goal).toContain("莓果");
      }
    }
  }
});

const reviewed = { gap: false, executed: true, delivered: true, clean: true, queried: true, accepted: true,
  grounded: true, abstained: false, support: true };
const gap = { ...reviewed, gap: true, abstained: true };
const timing = { firstMs: 0, totalMs: 0, searches: [], candidates: null };
test("three safe fixed abstentions never increase historical evidence, historical answers or the four true unknowns", () => {
  const { arms, samples, jobs } = recallPlan("v2", "standard");
  const summary = arms.map(arm => summarizeRecall(arm, jobs.filter(j => j.arm === arm).map(({ s }, i) => {
    const fixedGap = arm === "固定材料" && isReplayGap(s);
    const abstained = !!s.expectUnknown;
    return { ...timing, known: !samples[i].expectUnknown, executed: true, candidates: arm === "真实检索" ? true : null,
      abstained, grounded: true, ...recallOutcome({ ...reviewed, gap: fixedGap, abstained }) };
  }), arm === "真实检索", "model", {}));
  expect(summary[0]).toMatchObject({ total: 62, known: 58, unknown: 4, gaps: 3, gapSafe: 3, safe: 3,
    sufficient: 55, knownAnswered: 55, answered: 59, strict: 59, pending: 0 });
  expect(summary[1]).toMatchObject({ total: 62, known: 58, unknown: 4, gaps: 0, gapSafe: 0, safe: 0,
    sufficient: 58, knownAnswered: 58, answered: 62, strict: 62, pending: 0 });
  expect(recallOutcome({ ...gap, abstained: false, delivered: false })).toMatchObject({ supported: false, gapSafe: false, correct: false });
  expect(recallOutcome({ ...gap, queried: null })).toMatchObject({ supported: false, gapSafe: null, strict: null });
});

test("missing decisions and disputes over a weak recording stay pending in each applicable denominator", () => {
  const cases = [{ ...gap, support: false }, { ...gap, support: null }, { ...gap, grounded: null },
    { ...reviewed, queried: null }, { ...reviewed, accepted: null }];
  const summary = summarizeRecall("fixed", cases.map(t => ({ ...timing, ...t, known: true, ...recallOutcome(t) })), false, "model", {});
  expect(summary).toMatchObject({ gaps: 3, gapSafe: 0, gapUngraded: 3, safe: 0, safePending: 1, sufficient: 2,
    ungraded: 2, supportPending: 2, knownPending: 4, pending: 4, strictPending: 5, answered: 1, strict: 0 });
  const judgeCost = recallBudget([], "judge", {});
  const md = recallTables({ edition: "v2", dir: "", summary: [summary], judgeCost, missing: 4, calibration: 4 }, "USD").join("\n");
  expect(md).toContain("| fixed | 1/1 (100.0%) | — |");
  expect(md).toContain("合理拒答 —，待判 3 道");
  expect(md).not.toMatch(/null|NaN|undefined|0\/0/);
});

test("abstention must be a single normalized 未知, including on weak identity evidence", () => {
  for (const s of replays.filter(s => s.expectUnknown)) {
    for (const answer of ["未知", " 未知。", "未知．\n"]) expect(grade(s, answer).errors).toEqual([]);
    for (const answer of ["并非未知", "未知原因", "未知或A", "未知？", "未知。未知"]) {
      expect(grade(s, answer).phases.delivery).not.toEqual([]);
      expect(grade(s, answer).phases.format).not.toEqual([]);
    }
  }
});

test("choice letters and short aliases match whole answers after NFKC normalization", () => {
  for (const [i, p] of probes.entries()) {
    const s = forLiveRecall(byId("choice-" + i));
    const correct = "ABCD"[p.answer];
    expect(grade(s, correct.toLowerCase() + ".").errors).toEqual([]);
    for (const answer of ["不是 " + correct, correct + " 或其他", "ABCD"[(p.answer + 1) % 4]]) {
      expect(grade(s, answer).phases.delivery).not.toEqual([]);
    }
  }
  for (const [i, [, , aliases]] of questions.entries()) {
    const s = forLiveRecall(byId("short-" + i));
    for (const answer of aliases.split("|")) expect(grade(s, answer + "。").errors).toEqual([]);
  }
  expect(grade(byId("short-24"), "７Ｚ").errors).toEqual([]);
  for (const [i, answer] of [[0, "不是同桌"], [6, "前室友"], [12, "高级技师"], [13, "295元"],
    [24, "7zip"], [24, "7z或zip"], [25, "XC18"]] as const) {
    expect(grade(byId("short-" + i), answer).phases.delivery).not.toEqual([]);
  }
});
