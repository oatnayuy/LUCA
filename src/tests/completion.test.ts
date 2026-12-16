import { expect, test } from "bun:test";
import { once } from "node:events";
import { tool } from "ai";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { asyncTasks, inboxEvents, sessions } from "../db/schema";
import { IncompleteTaskError } from "../skills/completion";
import type { Delivery } from "../skills/completion";
import { createSkills } from "../skills/runtime";
import { createLlmWorkerHandler } from "../workers/llmWorker";
import { validateTask } from "../workers/registry";
import { startWorker } from "../workers/runner";
import { gatewayFixture } from "./gatewayFixture";
import { generated, MockLanguageModelV4 } from "./model";

const answer = (text: string) => generated({ type: "text", text });
const invoke = (toolName: string, args: object) => generated({
  type: "tool-call", toolName, toolCallId: crypto.randomUUID(), input: JSON.stringify(args),
});
const payload = { source: "  A😀\n", objective: "verify" };

// Independent names, input fields and result schema exercise the same runtime as production.
function fixture(model: MockLanguageModelV4, execute: () => unknown, deliverable?: Delivery) {
  return createLlmWorkerHandler({
    model, skillInstructions: "Verify the requested input.", tools: {},
    skills() {
      return createSkills("side", { role: "worker", entry: "inspect", checks: ["verify"], deliverable }, [
        { name: "inspect", scopes: ["side"], description: "Inspect", worker: {
          entry: { allow: ["verify"] }, instructions: () => "Inspect the input.",
        } },
        { name: "verify", scopes: ["side"], description: "Verify", worker: {
          instructions: () => "Verify the material.",
          tools: { probe: tool({ inputSchema: z.strictObject({ value: z.string() }), execute }) },
          completion: { tools: [{ tool: "probe", bind: { value: "source" }, result: z.strictObject({ valid: z.boolean() }) }] },
        } },
      ]);
    },
  });
}

function context(maxSteps = 8) {
  const controller = new AbortController();
  const evidence: string[] = [];
  let steps = 0;
  return {
    controller, evidence, steps: () => steps, taskId: "fixture", signal: controller.signal, maxSteps,
    onEvidence(name: string) { evidence.push(name); },
    async step<T>(run: (data: typeof payload, signal: AbortSignal) => Promise<T>) {
      controller.signal.throwIfAborted();
      if (++steps > maxSteps) throw new Error("Step limit exceeded");
      return run(payload, controller.signal);
    },
  };
}
const load = () => invoke("load_skill", { name: "verify" });
const probe = (value = payload.source) => invoke("probe", { value });

test("worker repairs premature completion, exact input and output under one budget", async () => {
  let executed = 0;
  const model = new MockLanguageModelV4({ doGenerate: [
    answer("All done"), load(), probe(payload.source.trim()), probe(), answer('{"other":1}'), answer('{"ok":false}'),
  ] });
  const handler = fixture(model, () => { executed++; return { valid: false }; },
    { format: "json", requiredFields: ["ok"], maxChars: 12 });
  const ctx = context();
  expect(await handler.run(ctx)).toBe('{"ok":false}');
  expect(ctx.steps()).toBe(6);
  expect(executed).toBe(1);
  expect(ctx.evidence).toEqual(["probe"]);
  expect(model.doGenerateCalls[0].tools?.map(t => t.name)).toEqual(["load_skill"]);
  expect(JSON.stringify(model.doGenerateCalls[1].prompt)).not.toContain("All done");
});

test("a contradictory measurement is repaired from the same receipt within the original step limit", async () => {
  const text = "A😀\n字";
  const handler = () => createLlmWorkerHandler({
    model: new MockLanguageModelV4({ doGenerate: [
      invoke("count_text", { text }), answer("5 characters, 2 lines."), answer("4 字符，3 行。"), answer("4 characters, 2 lines."),
    ] }),
    skillInstructions: "Measure", tools: {},
    skills: () => createSkills("main", { role: "worker", entry: "text_metrics" }),
  });
  function job(steps: number) {
    const ctx = context(steps);
    return { ...ctx, step<T>(run: (data: { text: string }, signal: AbortSignal) => Promise<T>) {
      return ctx.step((_, signal) => run({ text }, signal));
    } };
  }
  const ctx = job(4);
  expect(await handler().run(ctx)).toBe("4 characters, 2 lines.");
  expect(ctx.steps()).toBe(4);
  expect(ctx.evidence).toEqual(["count_text"]);
  await expect(handler().run(job(3))).rejects.toBeInstanceOf(IncompleteTaskError);
});

test("claims, malformed or failed tools, incorrect material and broken deliveries cannot pass", async () => {
  const claimed = answer('{"ok":true}');
  for (const bad of [() => null, () => ({ valid: "yes" }), () => { throw new Error("offline"); }]) {
    const ctx = context(4);
    const model = new MockLanguageModelV4({ doGenerate: [load(), probe(), claimed, claimed] });
    await expect(fixture(model, bad).run(ctx)).rejects.toBeInstanceOf(IncompleteTaskError);
    expect(ctx.evidence).toEqual([]);
  }
  const mismatch = new MockLanguageModelV4({ doGenerate: [load(), probe("A😀"), claimed] });
  const badCtx = context(3);
  await expect(fixture(mismatch, () => ({ valid: true })).run(badCtx)).rejects.toBeInstanceOf(IncompleteTaskError);
  expect(badCtx.evidence).toEqual([]);
  for (const text of ["", "{}", '{"ok":null}', '{"ok":"  "}', '{"ok":123456}', "invalid"]) {
    const model = new MockLanguageModelV4({ doGenerate: [load(), probe(), answer(text)] });
    await expect(fixture(model, () => ({ valid: true }), {
      format: "json", requiredFields: ["ok"], maxChars: 12,
    }).run(context(3))).rejects.toBeInstanceOf(IncompleteTaskError);
  }
});

test("trusted output schema survives reuse, unfinished generations and cancellation", async () => {
  const model = new MockLanguageModelV4({ doGenerate: [
    answer("wrong"), answer("accepted"), answer("wrong"),
    { ...answer("accepted"), finishReason: { unified: "length", raw: "length" } },
  ] });
  const handler = createLlmWorkerHandler({ model, skillInstructions: "Follow the contract.", tools: {},
    completion: { output: z.literal("accepted") } });
  expect(await handler.run(context(2))).toBe("accepted");
  await expect(handler.run(context(1))).rejects.toBeInstanceOf(IncompleteTaskError);
  await expect(handler.run(context(1))).rejects.toBeInstanceOf(IncompleteTaskError);
  const ctx = context();
  const cancelled = new MockLanguageModelV4({ doGenerate: [load(), probe(), answer("done")] });
  await expect(fixture(cancelled, () => {
    ctx.controller.abort();
    return { valid: true };
  }).run(ctx)).rejects.toMatchObject({ name: "AbortError" });
  expect(ctx.evidence).toEqual([]);
});

test("an unfulfilled assignment fails in the real queue without storing a success summary", async () => {
  const model = new MockLanguageModelV4({ doGenerate: answer("仅检查日期。") });
  const f = await gatewayFixture(model);
  const runner = startWorker(f.db, f.env, f.tasks, 6000, model);
  try {
    const [owner] = await f.db.insert(sessions).values({ userId: f.userId, scopeType: "main", scopeId: "default" }).returning();
    const job = { skill: "review_text", text: "月初开始，月底提交。", objective: "检查日期并精确计数", checks: ["text_metrics"] };
    const request = { ...job, checks: [{ skill: "text_metrics", range: "full", fields: ["characters"] }] };
    expect(validateTask("run_skill", request, "main")).toBe(true);
    expect(validateTask("run_skill", { ...request, deliverable: { maxChars: 0 } }, "main")).toBe(false);
    expect(validateTask("run_skill", { ...request, deliverable: { requiredFields: ["x"] } }, "main")).toBe(false);
    // An old job already in the queue still requires a successful model-driven tool call.
    const [task] = await f.db.insert(asyncTasks).values({ userId: f.userId, sourceSessionId: owner.id,
      title: "审核", taskType: "run_skill", payload: job }).returning();
    await runner.worker.waitUntilReady();
    const completed = once(runner.worker, "completed", { signal: AbortSignal.timeout(6000) });
    await f.tasks.dispatch.enqueue(task.id);
    await completed;
    const [result] = await f.db.select().from(asyncTasks).where(eq(asyncTasks.id, task.id));
    expect(result).toMatchObject({ status: "failed", resultSummary: null, errorMessage: new IncompleteTaskError().message });
    expect(model.doGenerateCalls).toHaveLength(3);
    expect(await f.db.select().from(inboxEvents).where(eq(inboxEvents.taskId, task.id))).toHaveLength(1);
    expect(await f.rows(owner.id)).toHaveLength(0);
  } finally { await runner.close(); await f.close(); }
}, 10_000);

test("local duplicate suppression follows declared argument bindings including multiple fields", async () => {
  const binding = {
    instructions: () => "Inspect the selected item.",
    tools: { inspect: tool({ inputSchema: z.object({ key: z.string(), version: z.number() }), execute: () => "executed" }) },
    completion: { tools: [{ tool: "inspect", bind: { key: "source", version: "revision" }, result: z.string() }] },
  };
  const runtime = createSkills("main", { role: "chat", delegate: true }, [
    { name: "inspect_item", scopes: ["main"], description: "Inspect an item",
      chat: binding, worker: { ...binding, entry: { allow: [] } } },
  ]);
  const opts = { toolCallId: "local", messages: [], context: {} };
  await runtime.discovery.load_skill.execute!({ name: "inspect_item" }, opts);
  runtime.delegate("inspect_item", { source: "abc", revision: 1 });
  const inspect = runtime.activeTools().inspect.execute!;
  expect(await inspect({ key: "abc", version: 1 }, opts)).toEqual({ status: "already_delegated" });
  expect(await inspect({ key: "abc", version: 2 }, opts)).toContain("executed");
  expect(await inspect({ key: "xyz", version: 1 }, opts)).toContain("executed");
});

test("worker evidence and loaded skills cannot pass from a completed task to another task", async () => {
  const model = new MockLanguageModelV4({ doGenerate: [load(), probe(), answer("first"), answer("second")] });
  const handler = fixture(model, () => ({ valid: true }));
  expect(await handler.run(context(3))).toBe("first");
  const next = context(2);
  await expect(handler.run(next)).rejects.toBeInstanceOf(IncompleteTaskError);
  expect(next.evidence).toEqual([]);
  expect(model.doGenerateCalls.at(-1)?.tools?.map(t => t.name)).toEqual(["load_skill"]);
});
