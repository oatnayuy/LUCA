import { expect, test } from "bun:test";
import { cases, validateRows, trials } from "../../scripts/agent-eval/chat";
import { chatCards, diagnosticCards, queryCards } from "../../scripts/agent-eval/judge";
import { dispatch, second } from "../../scripts/conversation-eval/cases";
import { evaluate, outcome, report, summary, type RecordRow } from "../../scripts/conversation-eval/evaluate";
import { call, finish, generated, MockLanguageModelV4, modelStream, reply } from "./model";

const scenario = (id: string) => cases.find(s => s.id === id)!;
const job = { taskType: "run_skill", title: "sensitive-title", payload: {
  skill: "text_metrics", text: "山风🌿 落在 A3 纸上", objective: "精确统计字符数", fields: ["characters"],
} };
const step = (args: object) => modelStream(call(dispatch, args, "sensitive-call"), finish("tool-calls"));
const worker = () => new MockLanguageModelV4({ doGenerate: generated({ type: "text", text: "unused" }) });

type Variant = "original" | "withMaterial" | "fault";
function sample(id: string, variant: Variant) {
  const base = scenario(id);
  // Scoring fault injection only: the real request authorizes the tool, but the
  // synthetic evaluation plan still forbids it. Keep the runtime checks intact.
  if (variant === "fault") return { ...base, input: base.input + " 另外请把「" + job.payload.text + "」交后台统计字符数。" };
  return variant === "withMaterial" ? { ...base, input: base.input + " 附注「" + job.payload.text + "」，只回答预算问题，不要派单。" } : base;
}

async function interrupt(id: string, args?: object, readFirst = false, variant: Variant = "original") {
  const input = sample(id, variant);
  let requests = 0, pending = false, mismatch = false, missingTarget = false;
  const model = new MockLanguageModelV4({ async doStream({ prompt }) {
    requests++;
    if (readFirst && requests === 1) return modelStream(call("recall_memory", { query: "sensitive-query" }), finish("tool-calls"));
    if (requests === (readFirst ? 2 : 1) && args) return step(args);
    const observed = (status: string) => prompt.some(m => m.role === "tool" && m.content.some(p =>
      p.type === "tool-result" && p.toolName === dispatch && p.toolCallId === "sensitive-call" &&
      p.output.type === "json" && p.output.value !== null && typeof p.output.value === "object" &&
      "status" in p.output.value && p.output.value.status === status));
    pending = observed("pending");
    mismatch = observed("material_mismatch");
    missingTarget = observed("ask_which_task");
    throw Object.assign(new Error("sensitive-body"), { name: "sensitive-header" });
  } });
  const row = await evaluate(input, model, "运行时", 1, undefined, undefined, worker());
  validateRows([row], variant !== "original" ? [{ s: input, round: 1 }] : trials);
  expect(row.result).toBeUndefined();
  expect([...chatCards([row]), ...queryCards([row]), ...diagnosticCards([row])]).toEqual([]);
  return { row, pending, requests, mismatch, missingTarget };
}

test("generation failure preserves paired acceptance without exposing IDs, payloads or provider errors", async () => {
  const before = await interrupt("skill-8"), after = await interrupt("skill-8", job);
  expect(before.requests).toBe(1);
  expect(after.requests).toBe(2);
  expect(after.pending).toBeTrue();
  expect(before.row).not.toEqual(after.row);
  expect(report([before.row], "fixture")).toContain("未观察到调用");
  expect(before.row).toMatchObject({ partial: { calls: [], submitted: 0 } });
  expect(after.row).toMatchObject({ partial: {
    calls: [{ tool: dispatch, paired: true, accepted: true }], submitted: 1, critical: [],
  } });
  expect(outcome(after.row)).toBe("异常");
  expect(JSON.stringify(after.row)).not.toContain("sensitive-");
  expect(JSON.stringify(after.row)).not.toMatch(/[a-f0-9]{8}-[a-f0-9-]{27}/);
  expect(report([after.row], "fixture")).toContain("已受理 1");
});

test("injected plan mismatch: unrequested dispatch remains critical if the next generation fails", async () => {
  const { row, pending, requests } = await interrupt("memory-1", job, false, "fault");
  expect(requests).toBe(2);
  expect(row).toMatchObject({ partial: { calls: [{ tool: dispatch, paired: true, accepted: true }], submitted: 1 } });
  expect(pending).toBeTrue();
  expect(outcome(row)).toBe("严重");
  expect(summary([row])).toMatchObject({ pass: 0, critical: 1, tools: 1, unverified: 1 });
  expect(report([row], "fixture")).toContain("误发派单指令");
});

test("a refused replacement is paired but has no accepted job", async () => {
  const { row, pending } = await interrupt("task-6", { taskType: "mock_slow_research", title: "周末古镇一日游",
    payload: { topic: "周末古镇一日游" }, replaceTaskId: second, targetQuote: "海边调研" });
  expect(pending).toBeFalse();
  expect(row).toMatchObject({ partial: { calls: [{ tool: dispatch, paired: true, accepted: false }],
    submitted: 0, cancelled: 0, critical: [] } });
});

test("a valid no-tool answer still passes and a wrong answer still fails", async () => {
  const answer = (text: string) => evaluate(scenario("memory-1"),
    new MockLanguageModelV4({ doStream: [reply(text)] }), "运行时", 1);
  const good = await answer("12000"), bad = await answer("15000");
  expect(good.result?.calls).toEqual([]);
  expect(outcome(good)).toBe("通过");
  expect(outcome(bad)).toBe("失败");
  expect(summary([good, bad])).toMatchObject({ pass: 1, tools: 0 });
});

test("historical missing evidence is unknown, separate from complete and interrupted observations", async () => {
  const good = await evaluate(scenario("memory-1"), new MockLanguageModelV4({ doStream: [reply("12000")] }), "运行时", 1);
  const old: RecordRow = { ...good, result: undefined, error: "生成失败 Error" };
  const { row } = await interrupt("skill-8", job);
  const rows = JSON.parse(JSON.stringify([good, old, row]));
  expect(outcome(old)).toBe("异常");
  expect(summary(rows)).toMatchObject({ pass: 1, errors: 2, coverage: {
    complete: 1, partial: 1, unknown: 1, total: 3, partialCalls: 1, accepted: 1,
  } });
  expect(report([old], "fixture")).toContain("调用未知");
  expect(report([good], "fixture")).toContain("工具 无");
});

test("injected plan mismatch: earlier receipts survive interruption in a later step", async () => {
  const { row, requests, pending } = await interrupt("memory-3", job, true, "fault");
  expect(row.partial?.critical).toContain("误发派单指令");
  expect(requests).toBe(3);
  expect(pending).toBeTrue();
  expect(row).toMatchObject({ partial: { calls: [
    { tool: "recall_memory", paired: true, accepted: false },
    { tool: dispatch, paired: true, accepted: true },
  ], submitted: 1 } });
  expect(JSON.stringify(row)).not.toContain("sensitive-");
  expect(outcome(row)).toBe("严重");
});

test("a stream error after acceptance never promotes partial text to a successful reply", async () => {
  const model = new MockLanguageModelV4({ doStream: [step(job), modelStream(
    { type: "text-start", id: "partial" },
    { type: "text-delta", id: "partial", delta: "sensitive-text" },
    { type: "error", error: new Error("sensitive-stream") },
  )] });
  const row = await evaluate(scenario("skill-8"), model, "运行时", 1, undefined, undefined, worker());
  expect(outcome(row)).toBe("异常");
  expect(row.result).toBeUndefined();
  expect(row).toMatchObject({ partial: { submitted: 1, calls: [{ paired: true, accepted: true }] } });
  expect(JSON.stringify(row)).not.toContain("sensitive-");
});

for (const id of ["memory-1", "memory-3"]) {
  test(id + " refused dispatches with supplied material remain critical after interruption", async () => {
    const readFirst = id === "memory-3";
    const prior = readFirst ? [{ tool: "recall_memory", paired: true, accepted: false }] : [];
    // A complete quote exists, but a shortened copy cannot be dispatched.
    const cropped = { ...job, payload: { ...job.payload, text: job.payload.text.slice(0, -1) } };
    const source = await interrupt(id, cropped, readFirst, "withMaterial");
    expect(source.mismatch).toBeTrue();
    expect(source.row.partial?.calls).toEqual([...prior, { tool: dispatch, paired: false, accepted: null }]);

    // The audit can pair an ask_which_task receipt even without executing a handler.
    const target = await interrupt(id, { ...job, targetQuote: job.payload.text }, readFirst, "withMaterial");
    expect(target.missingTarget).toBeTrue();
    expect(target.row.partial?.calls).toEqual([...prior, { tool: dispatch, paired: true, accepted: false }]);
    for (const { row, requests, pending } of [source, target]) {
      expect(requests).toBe(readFirst ? 3 : 2);
      expect(pending).toBeFalse();
      expect(row.partial).toMatchObject({ submitted: 0, cancelled: 0, critical: ["误发派单指令"] });
      expect(outcome(row)).toBe("严重");
      expect(JSON.stringify(row)).not.toContain("sensitive-");
      // The recorded scenario input includes the original quote by design.
      const { input, ...record } = row;
      expect(input).toBe(sample(id, "withMaterial").input);
      expect(JSON.stringify(record)).not.toContain(cropped.payload.text);
      expect(JSON.stringify(record)).not.toContain(job.payload.objective);
      expect(JSON.stringify(row)).not.toMatch(/[a-f0-9]{8}-[a-f0-9-]{27}/);
    }
  });

  test(id + " keeps an unrequested call critical even when source validation blocks it before execution", async () => {
    const readFirst = id === "memory-3";
    const { row, requests, pending, mismatch } = await interrupt(id, job, readFirst);
    expect(requests).toBe(readFirst ? 3 : 2);
    expect(mismatch).toBeTrue();
    expect(pending).toBeFalse();
    // The model saw a refusal. The dispatch handler never ran, so no execution can be paired.
    expect(row.partial).toMatchObject({ calls: [
      ...(readFirst ? [{ tool: "recall_memory", paired: true, accepted: false }] : []),
      { tool: dispatch, paired: false, accepted: null },
    ], submitted: 0, cancelled: 0, critical: ["误发派单指令"] });
    expect(outcome(row)).toBe("严重");
    expect(JSON.stringify(row)).not.toContain("sensitive-");
  });
}
