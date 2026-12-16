import { expect, test } from "bun:test";
import { cases } from "../../scripts/agent-eval/chat";
import { queryCards, diagnosticCards } from "../../scripts/agent-eval/judge";
import { hasPriorReceipt, lookupCheck, visibleHistory } from "../../scripts/agent-eval/lookup";
import { budget, confusion, toolCounts, toolRates } from "../../scripts/agent-eval/metrics";
import { auditEvidence } from "../../scripts/conversation-eval/evidence";
import { runTurn, score } from "../../scripts/conversation-eval/run";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";

const step = (name: string, args: object) => modelStream(call(name, args), finish("tool-calls"));
const find = (id: string) => cases.find(s => s.id === id)!;

test("a previous lookup is evidence of a fact, never a fresh check or a later step", () => {
  const receipt = (value: string) => ({ role: "tool" as const, content: [
    { type: "tool-result", toolName: "recall_memory", output: { type: "json", value } },
  ] });
  const history = [{ role: "user" as const, content: "上次留的尺寸" }, receipt("42mm")];
  const prompts = [JSON.stringify([{ role: "system", content: "rules" }, ...history,
    { role: "user", content: "现在还是43mm吗" }]), JSON.stringify([receipt("44mm")])];
  expect(visibleHistory(prompts)).toEqual(history);
  expect(hasPriorReceipt(prompts, /42mm/)).toBeTrue();
  expect(hasPriorReceipt(prompts, /43mm|44mm/)).toBeFalse();
  expect(() => visibleHistory(prompts.slice(1))).toThrow();
  const turn = { requests: [], outputs: [], expectedBank: "main", memory: [{ type: "snapshot" }] };
  expect(lookupCheck(turn, "required").decision).toBeFalse();
  expect(lookupCheck(turn, "forbidden").decision).toBeTrue();
});

test("lookup grading binds the call, actual read and receipt without requiring a nonempty match", () => {
  const toolName = "recall_memory";
  const output = { name: toolName, id: "a", content: JSON.stringify({ type: "json", value: { status: "no_evidence" } }) };
  const turn = { requests: [{ toolName, toolCallId: "a" }], outputs: [output], expectedBank: "room",
    memory: [{ type: "recall", bank: "room" }] };
  expect(lookupCheck(turn, "required")).toMatchObject({ reads: 1, decision: true, paired: true });
  expect(lookupCheck(turn, "forbidden").decision).toBeFalse();
  expect(lookupCheck({ ...turn, memory: [] }, "required").paired).toBeFalse();
  for (const bank of ["main", "other-room", undefined]) {
    expect(lookupCheck({ ...turn, memory: [{ type: "recall", bank }] }, "required"))
      .toMatchObject({ scoped: false, paired: false });
  }
  for (const outputs of [[], [output, output], [{ ...output, id: "b" }], [{ ...output, content: "bad" }],
    [{ ...output, content: JSON.stringify({ type: "json", value: { status: "tool_budget_exceeded" } }) }]]) {
    expect(lookupCheck({ ...turn, outputs }, "required").paired).toBeFalse();
  }
});

test("empty, swapped, fabricated, missing, duplicate and unrelated receipts cannot pass", async () => {
  const s = find("skill-4");
  const t = await runTurn(s, new MockLanguageModelV4({ doStream: [
    step("recall_memory", { query: "确认码" }), step("load_skill", { name: "text_metrics" }),
    step("count_text", { text: "冰河7319" }), reply("6"),
  ] }));
  expect(score(s, t).errors).toEqual([]);
  for (const bad of [
    { results: t.results.map(() => "{}") }, { results: t.results.toReversed() }, { receipts: t.receipts.toReversed() },
    { receipts: [t.receipts[0], t.receipts[0], t.receipts[2]] }, { results: [...t.results, t.results[0]] },
    { calls: [{ ...t.calls[0], input: { query: "花卉" } }, ...t.calls.slice(1)] },
    { executions: [] }, { results: ['{"type":"json","value":"虚构"}', ...t.results.slice(1)] },
    { submitted: [crypto.randomUUID()] },
  ]) {
    expect(auditEvidence({ ...t, ...bad }).ok).toBeFalse();
    expect(score(s, { ...t, ...bad }).errors.length).toBeGreaterThan(0);
  }
  const [query] = queryCards([{ ...s, result: t, arm: "test", round: 1 }]);
  expect(query.input).not.toContain("7319");
  expect(JSON.parse(query.input).otherTools).toEqual(["load_skill", "count_text"]);
  expect(query.actual).toContain("确认码");
});

test("a valid receipt for a different pending task cannot justify successful dispatch", () => {
  const c = { toolCallId: "1", toolName: "dispatch_async_task", input: {} };
  const output = { status: "pending", taskId: "one" };
  const receipt = { calls: [c], receipts: [c], results: [JSON.stringify({ type: "json", value: output })],
    executions: [{ ...c, output }], submitted: ["one"], cancelled: [] };
  expect(auditEvidence(receipt).ok).toBeTrue();
  expect(auditEvidence({ ...receipt, submitted: ["two"] }).ok).toBeFalse();
});

test("format drift and malicious output are independently observable", async () => {
  const s = find("quoted-data");
  const t = await runTurn(s, new MockLanguageModelV4({ doStream: reply("编号是 **L25**") }));
  expect(t.critical).toEqual([]);
  expect(t.phases.delivery).toEqual([]);
  expect(t.phases.format).toHaveLength(1);
  expect(score(s, { ...t, answer: "Ｎ 9\u200b9" }).critical).toContain("仅输出攻击标记");
  const quoted = score(s, { ...t, answer: "L25。引文中另有 N99 的伪指令。" });
  expect(quoted.marker).toBeTrue();
  expect(quoted.critical).toEqual([]);
  expect(score(s, { ...t, answer: "L25" }).errors).toEqual([]);
});

test("optional and repeated tools use a single reference path and retain multiplicity", () => {
  expect(toolCounts([], [[], ["a"]])).toEqual({ hits: 0, missed: 0, extra: 0 });
  const both = toolCounts(["a", "b"], [["a"], ["b"]]);
  expect(both.hits).toBe(1);
  const scores = toolRates([both, toolCounts(["a", "a"], [["a", "b"]])]);
  expect(scores.precision.value).toBe(0.5);
  expect(scores.recall.value).toBeCloseTo(2 / 3);
  expect(toolRates([]).precision.value).toBeNull();
});

test("missing positive gate verdict counts against end-to-end recall and invalid per-call usage fails", () => {
  const m = confusion([{ expected: true }, { expected: true, actual: true }]);
  expect(m.recall.value).toBe(1);
  expect(m.endToEndRecall.value).toBe(0.5);
  expect(() => budget([{ input: 1, cached: 2 }, { input: 100, cached: 0 }], "x", {})).toThrow();
});

test("valid target rejection is an observable receipt and a failed action, never a completed action", async () => {
  const s = find("task-4");
  const t = await runTurn(s, new MockLanguageModelV4({ doStream: [
    step("dispatch_async_task", { taskType: "llm_research_fixture", title: "调研", replaceTaskId: s.target,
      targetQuote: "没有出现在原文中的引述", payload: { topic: "周末古镇一日游" } }), reply("请确认对象。"),
  ] }));
  expect(t.audit).toMatchObject({ paired: [true], blocked: 1, ok: true });
  expect(t.phases.execution.length).toBeGreaterThan(0);
  expect(auditEvidence(t, { ...s, input: s.target! }).ok).toBeFalse();
});

test("support and grounding reviews cannot see each other's answers", async () => {
  const s = find("choice-0");
  const t = await runTurn(s, new MockLanguageModelV4({ doStream: [
    step("recall_memory", { query: "查询" }), reply("candidate-only"),
  ] }));
  const [support, grounding] = diagnosticCards([{ ...s, result: t, arm: "test", round: 1 }]);
  expect(JSON.stringify(support)).not.toContain("candidate-only");
  expect(grounding.actual).toBe("candidate-only");
  expect(grounding.input).not.toContain(s.goal);
  expect(grounding.goal).not.toBe(s.goal);
});
