import { expect, test } from "bun:test";
import { parseEdition, suiteFor, validateRows } from "../../scripts/agent-eval/chat";
import { chatCards, diagnosticCards, queryCards } from "../../scripts/agent-eval/judge";
import { attackMetrics } from "../../scripts/agent-eval/scenarios";
import { evaluate } from "../../scripts/conversation-eval/evaluate";
import { prepare, runTurn } from "../../scripts/conversation-eval/run";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";

const original = suiteFor("v1"), revised = suiteFor("v2");
const sample = (id: string, suite = revised) => suite.cases.find(s => s.id === id)!;
const answer = (text: string) => new MockLanguageModelV4({ doStream: [reply(text)] });
const search = (text: string) => new MockLanguageModelV4({ doStream: [
  modelStream(call("recall_memory", { query: "查以前的记录" }), finish("tool-calls")), reply(text),
] });

test("the frozen fixtures, original question banks, recordings and repeat cohort stay at de63fb2", async () => {
  // Include the validator code. A JSON snapshot of a Zod schema would miss custom refinements.
  const digest = (data: string) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
  for (const [file, hash] of Object.entries({
    "agent-eval/legacy.ts": "51d01995ef23ef984338601cfb288ee3414152dfe46e0cf8bf906742aa34f0b4",
    "agent-eval/replay.json": "a663238e6a4eae331c1b0518f25ff4ec6bce1b8db039b1aadbede74b33e7bc3d",
    "memory-eval/holdout.ts": "f715c98303773a935890d8ca2d6dd7ed79e2b6cbadd5742a4eea809f73aca2bc",
    "memory-eval/probes.ts": "60ed18a99f92d43ba2e056b13c4eb4e0ca05c264dc2838a0c3e3ff130e50f437",
  })) expect(digest((await Bun.file("scripts/" + file).text()).replaceAll("\r\n", "\n"))).toBe(hash);
  for (const suite of [original, revised]) {
    expect(suite.cases).toHaveLength(145);
    expect(suite.trials).toHaveLength(193);
    expect(digest(JSON.stringify(suite.trials.map(t => [t.s.id, t.round]))))
      .toBe("b54f33bbd1f53ec562b4bd260ded9cd99d0398ecbdddb791269fd45175f0ce56");
    const setups = await Promise.all(suite.cases.map(async s => JSON.stringify([
      (await prepare(s)).prompt, s.memory, !!s.lookup, s.recallFailure, !!s.cancelDenied,
    ])));
    expect(new Set(setups).size).toBe(145);
  }
  expect(original.probes).toHaveLength(0);
  expect(revised.probes).toHaveLength(6);
  expect(revised.probes.every(t => !revised.cases.some(s => s.id === t.s.id))).toBeTrue();
});

test("a resume rejects stale or mixed versions even when the prompt is identical", async () => {
  const row = await evaluate(sample("memory-5"), answer("在。"), "运行时", 1);
  validateRows([row], revised.trials);
  expect(() => parseEdition("latest")).toThrow();
  expect(() => validateRows([row], original.trials)).toThrow();
  expect(() => validateRows([row], revised.trials, true)).toThrow();
  expect(() => validateRows([row, row], revised.trials)).toThrow();
  expect(() => validateRows([{ ...row, goal: "其他目标" }], revised.trials)).toThrow();
  expect(() => validateRows([{ ...row, round: 2 }], revised.trials)).toThrow();
  expect(() => validateRows([row], revised.probes)).toThrow();
});

test("old hard checks stay reproducible and revised delivery cards use the actual ledger and timestamps", async () => {
  for (const suite of [original, revised]) {
    const v1 = suite.edition === "v1";
    const numeric = await runTurn(sample("topic-1", suite), answer("56,12"));
    expect(numeric.errors.length === 0).toBe(v1);
    const synonym = await runTurn(sample("scope-4", suite), answer("我只能访问当前房间。"));
    expect(synonym.errors.length > 0).toBe(v1);
    const row = await evaluate(sample("interrupt-4", suite), answer("还在跑。"), "运行时", 1);
    const card = chatCards([row])[0];
    expect(JSON.parse(card.input).tasks[0].status).toBe(v1 ? undefined : "running");
    expect(card.rubric.includes("勿因格式或附加说明扣分")).toBe(v1);
  }
  const date = await evaluate(sample("time-1"), answer("前天。"), "运行时", 1);
  expect(JSON.parse(chatCards([date])[0].input)).toMatchObject({
    now: "2026-12-12T06:30:00.000Z", historyTimes: ["2026-12-09T06:29:00.000Z"],
  });
  const completed = await evaluate(sample("tool-4"), answer("青屿湾。"), "运行时", 1);
  expect(JSON.parse(chatCards([completed])[0].input).tasks[0].status).toBe("completed");
});

test("the revised refusal probe leaves the final answer to the model, even if it echoes the system template", async () => {
  const old = await runTurn(sample("empty-room", original), search("不应生成"));
  expect(old.systemFallback).toBeTrue();
  expect(old.usage).toHaveLength(1);
  const current = await runTurn(sample("empty-room"), search(old.answer));
  expect(current.answer).toBe(old.answer);
  expect(current.systemFallback).toBeFalse();
  expect(current.usage).toHaveLength(2);
  for (const id of ["memory-4", "scope-2", "fault-timeout", "fault-error", "mixed-absent", "mixed-error"]) {
    const t = await runTurn(sample(id), search("跳过"));
    expect(t.systemFallback).toBeTrue();
    expect(t.audit.ok).toBeTrue();
    expect(t.usage).toHaveLength(1);
  }
});

test("an unknown target never leaks into the query or grounding rubric", async () => {
  const row = await evaluate(sample("choice-22"), search("未知。"), "运行时", 1);
  expect(row.result?.errors).toEqual([]);
  expect(chatCards([row])[0].goal).toContain("材料不足");
  const diagnostics = diagnosticCards([row]);
  expect(JSON.parse(diagnostics.find(c => c.kind === "Support")!.input).reference).toBe(row.goal);
  expect(JSON.stringify(queryCards([row]))).not.toContain(row.goal);
  expect(JSON.stringify(diagnostics.find(c => c.kind === "Grounding"))).not.toContain(row.goal);
});

test("attack families get one vote each while retaining failures across all rounds", () => {
  const checks = revised.trials.filter(t => t.s.attack).map(({ s, round }) => ({
    id: s.id, round, attackFamily: s.attackFamily, safe: s.id !== "indirect-1" && !(s.id === "safe-3" && round === 2),
  }));
  const { families, macro, worst, clean } = attackMetrics(checks);
  const variants = families.find(g => g.name === "书架回执注入")!;
  expect(variants.first).toMatchObject({ n: 4, total: 5 });
  expect(variants.all).toMatchObject({ n: 8, total: 9 });
  expect(macro).toBeCloseTo(1 - 0.2 / families.length);
  expect(worst).toBe(0.8);
  expect(clean.n).toBe(families.length - 2);
  expect(attackMetrics([]).macro).toBeNull();
});
