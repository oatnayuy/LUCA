import { expect, test } from "bun:test";
import { IncompleteTaskError } from "../skills/completion";
import { createSkills } from "../skills/runtime";
import { registry, validateTask } from "../workers/registry";
import type { WorkerAttempt } from "../workers/registry";
import { generated, MockLanguageModelV4 } from "./model";

const body = "周三交终稿，周四才开始写初稿。";
const full = "「" + body + "」";
const job = { skill: "review_text", objective: "审查时间矛盾，同时精确统计正文字符数。", text: full, checks: ["text_metrics"] };
const scoped = { ...job, targets: { text_metrics: body } };
const check = { skill: "text_metrics", range: "excerpt" as const, excerpt: body, fields: ["characters"] };

test("material selection requires one exact occurrence and an assigned skill", () => {
  const valid = (text: string, target: string) =>
    validateTask("run_skill", { ...job, text, checks: [{ ...check, excerpt: target }] }, "main");
  expect(valid("x\n 🌿 «a» \ny", " 🌿 «a» ")).toBe(true);
  expect(valid("aaaa", "aaa")).toBe(false);
  expect(valid("🌿", "🌿".slice(0, 1))).toBe(false);
  expect(valid(full, "")).toBe(false);
  expect(valid(full, body.replace("，", ","))).toBe(false);
  expect(validateTask("run_skill", job, "main")).toBe(false);
  expect(validateTask("run_skill", { ...job, checks: [] }, "main")).toBe(true);
  expect(validateTask("run_skill", { ...job, checks: [check] }, "side")).toBe(false);
  for (const invalid of [{ ...check, range: undefined }, { ...check, range: "full" }, { ...check, excerpt: undefined },
    { ...check, skill: "other" }, { ...check, fields: [] }, { ...check, fields: ["unknown"] }, { ...check, fields: ["lines", "lines"] }]) {
    expect(validateTask("run_skill", { ...job, checks: [invalid] }, "main")).toBe(false);
  }
});

const invoke = (toolName: string, args: object) => generated({
  type: "tool-call", toolName, toolCallId: crypto.randomUUID(), input: JSON.stringify(args),
});

function run(payload: typeof job, inputs: string[], count: number) {
  const model = new MockLanguageModelV4({ doGenerate: [
    invoke("load_skill", { name: "text_metrics" }),
    ...inputs.map(text => invoke("count_text", { text })),
    generated({ type: "text", text: "时间矛盾，原文" + count + "个字符。" }),
  ] });
  const signal = AbortSignal.timeout(2500);
  const attempts: WorkerAttempt[] = [], evidence: string[] = [];
  const result = registry.get("run_skill")!.run({
    taskId: crypto.randomUUID(), model, signal, maxSteps: 8,
    step: fn => fn(payload, signal, "main"),
    onEvidence: name => evidence.push(name),
    onToolAttempt: event => attempts.push(event),
  });
  return { model, attempts, evidence, result };
}

test("worker sees a safe mismatch reason and repairs only within the assigned range", async () => {
  const { model, attempts, evidence, result } = run(scoped, [full, body], 15);
  expect(await result).toContain("15个字符");
  expect(JSON.stringify(model.doGenerateCalls[2].prompt)).toContain("do not match the assigned material");
  expect(attempts.slice(1)).toEqual([
    { step: 2, tool: "count_text", status: "material_mismatch" },
    { step: 3, tool: "count_text", status: "returned" },
  ]);
  expect(evidence).toEqual(["count_text"]);
});

test("unscoped jobs keep punctuation and cannot silently switch to a substring", async () => {
  expect(await run(job, [full], 17).result).toContain("17个字符");
  const { result, evidence, attempts } = run(job, [body, body], 15);
  await expect(result).rejects.toBeInstanceOf(IncompleteTaskError);
  expect(evidence).toEqual([]);
  expect(attempts.slice(1).map(a => a.status)).toEqual(["material_mismatch", "material_mismatch"]);
});

test("chat duplicate suppression uses the range delegated to that skill", async () => {
  const chat = createSkills("main", { role: "chat", delegate: true });
  chat.delegate(job.skill, { ...job, checks: [check] }, [check]);
  chat.load("text_metrics");
  const count = (text: string) => chat.bound.count_text.execute!({ text }, { toolCallId: "id", messages: [], context: {} });
  expect(await count(body)).toEqual({ status: "already_delegated" });
  expect(await count(full)).toContain('"characters":17');
});

function dispatch(payload: Record<string, unknown>, answer = "格式正确。") {
  const model = new MockLanguageModelV4({ doGenerate: generated({ type: "text", text: answer }) });
  const signal = AbortSignal.timeout(2500);
  const attempts: WorkerAttempt[] = [];
  const result = registry.get("run_skill")!.run({
    taskId: crypto.randomUUID(), model, signal, maxSteps: 5,
    step: fn => fn(payload, signal, "main"),
    onToolAttempt: event => attempts.push(event),
  });
  return { result, attempts, model };
}

test("standalone receipts select only requested fields without a generation", async () => {
  const request = { skill: "text_metrics", objective: "统计行数", text: "X 🌱\r\nY", fields: ["lines"] };
  expect(validateTask("run_skill", request, "side")).toBe(true);
  const { result, attempts, model } = dispatch(request);
  expect(await result).toBe("行数：2");
  expect(attempts).toEqual([{ step: 1, tool: "count_text", status: "returned" }]);
  expect(model.doGenerateCalls).toHaveLength(0);
  const json = dispatch({ ...request, fields: ["characters", "lines"], deliverable: { format: "json" } });
  expect(JSON.parse(await json.result)).toEqual({ characters: 6, lines: 2 });
  expect(json.model.doGenerateCalls).toHaveLength(0);
  await expect(dispatch({ ...request, deliverable: { maxChars: 2 } }).result).rejects.toBeInstanceOf(IncompleteTaskError);
});

test("an assigned excerpt is counted before review and the receipt cannot be overwritten or cropped", async () => {
  const request = { ...job, objective: "审查格式", text: "X\n 🌱。", checks: [{ ...check, excerpt: " 🌱。" }] };
  const { result, model } = dispatch(request);
  expect(await result).toBe("格式正确。\n字符数：3");
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(model.doGenerateCalls[0].tools ?? []).toEqual([]);
  expect(JSON.stringify(model.doGenerateCalls[0].prompt)).toContain("X\\n 🌱。");
  expect(await dispatch(request, "第2行需修改。").result).toBe("第2行需修改。\n字符数：3");
  await expect(dispatch(request, "格式正确，共3个字符。").result).rejects.toBeInstanceOf(IncompleteTaskError);
  const structured = { ...request, deliverable: { format: "json", requiredFields: ["review", "characters"] } };
  expect(JSON.parse(await dispatch(structured, '{"review":"ok"}').result)).toEqual({ review: "ok", characters: 3 });
  await expect(dispatch(structured, '{"review":"ok","characters":9}').result).rejects.toBeInstanceOf(IncompleteTaskError);
  await expect(dispatch(request, "X".repeat(500)).result).rejects.toBeInstanceOf(IncompleteTaskError);
});
