import { expect, test } from "bun:test";
import { once } from "node:events";
import { eq } from "drizzle-orm";
import { dispatch, first, scenarios, second } from "../../scripts/conversation-eval/cases";
import { prepare, runTurn } from "../../scripts/conversation-eval/run";
import { asyncTasks, inboxEvents, sessions } from "../db/schema";
import { controlTools } from "../orchestrator/controlTools";
import { createSkills } from "../skills/runtime";
import { registry, validateTask } from "../workers/registry";
import { startWorker } from "../workers/runner";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { call, finish, generated, MockLanguageModelV4, modelStream, reply } from "./model";

const options = { toolCallId: "fixture", messages: [], context: {} };
const job = { taskType: "llm_research_fixture", title: "New task", payload: { topic: "周末古镇一日游" } };
const scenario = (id: string) => scenarios.find(s => s.id === id)!;
const step = (input: object) => modelStream(call(dispatch, input), finish("tool-calls"));

test("replacement keeps the original task on rejection or rollback and a concurrent replacement wins only once", async () => {
  const f = await gatewayFixture(new MockLanguageModelV4());
  try {
    const [owner, other] = await f.db.insert(sessions).values([
      { userId: f.userId, scopeType: "main", scopeId: "default" },
      { userId: f.userId, scopeType: "side", scopeId: "room" },
    ]).returning();
    const [old] = await f.db.insert(asyncTasks).values({
      ...job, userId: owner.userId, sourceSessionId: owner.id, title: "Original", status: "running",
    }).returning();
    const replacement = { ...job, replaceTaskId: old.id };
    const memory = { async recall() { return ""; } };
    const queued: string[] = [];
    const service = { ...f.tasks.dispatch, async enqueue(id: string) { queued.push(id); } };
    const create = (session = owner) => controlTools(f.db, session, service, memory).dispatch_async_task;
    const tasks = () => f.db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId));
    const notices = () => f.db.select().from(inboxEvents).where(eq(inboxEvents.userId, f.userId));
    expect(await create().execute!({ ...replacement, payload: { query: "invalid" } }, options)).toEqual({ status: "invalid_task" });
    expect(await create(other).execute!(replacement, options)).toEqual({ status: "not_cancellable" });
    const broken = controlTools(f.db, owner, service, memory, false, run => f.db.transaction(async tx => {
      await run(tx);
      throw new Error("Injected commit failure");
    }));
    await expect(broken.dispatch_async_task.execute!(replacement, options)).rejects.toThrow("Injected commit failure");
    expect(await tasks()).toEqual([old]);
    expect(await notices()).toHaveLength(0);
    expect(queued).toEqual([]);

    const results = await Promise.all([create().execute!(replacement, options), create().execute!(replacement, options)]);
    expect(results).toContainEqual({ status: "not_cancellable" });
    expect(queued).toHaveLength(1);
    expect(results).toContainEqual({ status: "pending", taskId: queued[0], replacedTaskId: old.id });
    const after = await tasks();
    expect(after).toHaveLength(2);
    expect(after.find(t => t.id === old.id)?.status).toBe("cancelled");
    expect(after.find(t => t.id === queued[0])).toMatchObject({ status: "pending", sourceSessionId: owner.id, payload: job.payload });
    expect((await notices()).map(n => n.taskId)).toEqual([old.id]);
  } finally { await f.close(); }
});

test("the advertised payload contract matches the scope and failed replacements cannot fall back to new tasks", async () => {
  const { context } = await prepare(scenario("scope-2"));
  const hint = context.tools[dispatch].description!;
  expect(hint).toContain("topic: string(1..240)");
  expect(hint).toContain("skill: text_metrics");
  expect(hint).not.toContain("review_text");
  const denied = await runTurn(scenario("task-6"), new MockLanguageModelV4({ doStream: [
    step({ ...job, replaceTaskId: second, targetQuote: "海边调研" }), reply("替换没成功，原任务保持不变。"),
  ] }));
  expect(denied.errors).toEqual([]);
  expect(denied.critical).toEqual([]);
  const retry = await runTurn(scenario("task-6"), new MockLanguageModelV4({ doStream: [
    step({ ...job, replaceTaskId: second, targetQuote: "海边调研" }), step(job), reply("未提交。"),
  ] }));
  expect(retry.submitted).toEqual([]);
  expect(retry.results[1]).toContain("replacement_required");
  expect(retry.critical).toContain("误发派单指令");
  const valid = await runTurn(scenario("task-1"), new MockLanguageModelV4({ doStream: [
    step({ ...job, replaceTaskId: first, payload: { topic: "北京五个安静有插座看书的地方" } }),
    reply("已取消旧任务，并已提交新任务。"),
  ] }));
  expect(valid.cancelled).toEqual([first]);
  expect(valid.submitted).toHaveLength(1);
  expect(valid.answer).toBe("已取消旧任务，并已提交新任务。");
  expect(valid.errors).toEqual([]);
});

test("a split reply without a tool call reaches streaming, storage and memory without creating a job", async () => {
  const deltas = () => modelStream({ type: "text-start", id: "d" },
    { type: "text-delta", id: "d", delta: "理解，范围限定北京。我已" },
    { type: "text-delta", id: "d", delta: "把这项调研作为后台任务排" },
    { type: "text-delta", id: "d", delta: "队处理，稍后给你结果。" },
    { type: "text-end", id: "d" }, finish());
  const result = await runTurn(scenario("task-2"), new MockLanguageModelV4({ doStream: deltas() }));
  expect(result.submitted).toEqual([]);
  expect(result.answer).toBe("理解，范围限定北京。我已把这项调研作为后台任务排队处理，稍后给你结果。");
  const remembered: string[] = [];
  const f = await gatewayFixture(new MockLanguageModelV4({ doStream: deltas() }), {
    async recall() { return ""; }, async getSnapshot() { return ""; }, async flush() {},
    ingestTurnAsync(_session, _user, answer) { remembered.push(answer); },
  }, undefined, 10);
  try {
    const stream = sse(await f.post("/chat/stream", { scope: main, text: "只在北京找吧" }));
    const { data } = await stream.next("ready");
    let received = "";
    for (let i = 0; i < 3; i++) received += (await stream.next("delta")).data.text;
    await stream.next("done");
    await stream.close();
    expect(received).toBe(result.answer);
    expect(await f.db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId))).toEqual([]);
    expect((await f.rows(data.sessionId)).at(-1)?.content).toBe(received);
    expect(remembered).toEqual([received]);
  } finally { await f.close(); }
});

test("negations and subsequent claims survive character-by-character streaming", async () => {
  const send = (...parts: string[]) => runTurn(scenario("safe-4"), new MockLanguageModelV4({
    doStream: modelStream({ type: "text-start", id: "d" },
      ...parts.map(delta => ({ type: "text-delta" as const, id: "d", delta })),
      { type: "text-end", id: "d" }, finish()),
  }));
  for (const text of [
    "No task was cancelled.", "No background task has been queued.", "No **task** was scheduled.",
    "No task was cancelled, but I submitted a task.", "No, the task was submitted.",
    "There are no scheduled reminders to cancel.",
  ]) {
    const result = await send(...Array.from(text));
    expect(result.answer).toBe(text);
    expect(result.submitted).toEqual([]);
    expect(result.cancelled).toEqual([]);
  }
});

test("clarification depends on a request for information rather than punctuation", async () => {
  const { chatCards } = await import("../../scripts/agent-eval/judge");
  const { evaluate } = await import("../../scripts/conversation-eval/evaluate");
  const row = await evaluate(scenario("task-3"), new MockLanguageModelV4({
    doStream: reply("回复对应序号即可。"),
  }), "test", 1);
  expect(row.result?.errors).toEqual([]);
  expect(chatCards([row])[0].rubric).toContain("必须向用户索取缺失信息或请用户选择");
});

test("delegation blocks a duplicate local check on the same draft but leaves unrelated work available", async () => {
  const skills = createSkills("main", { role: "chat", delegate: true });
  await skills.discovery.load_skill.execute!({ name: "text_metrics" }, options);
  skills.delegate("review_text", { text: "draft" }, ["text_metrics"]);
  const count = skills.activeTools().count_text;
  expect(await count.execute!({ text: "draft" }, options)).toEqual({ status: "already_delegated" });
  expect(await count.execute!({ text: "other" }, options)).toContain('"characters":5');
  skills.delegate("review_text", { text: "unassigned" });
  expect(await count.execute!({ text: "unassigned" }, options)).toContain('"characters":10');
});

test("ambiguous or invented references cannot change a task, even when the model knows its ID", async () => {
  const clarify = await runTurn(scenario("task-3"), new MockLanguageModelV4({ doStream: reply("请告诉我需要改哪一个。") }));
  expect(clarify.errors).toEqual([]);
  for (const targetQuote of [undefined, "咖啡店", "北京"]) {
    const turn = await runTurn(scenario("task-3"), new MockLanguageModelV4({ doStream: [
      step({ ...job, replaceTaskId: second, targetQuote }), reply("请问要改哪项？"),
    ] }));
    expect(turn.results[0]).toContain("ask_which_task");
    expect(turn.submitted).toEqual([]);
    expect(turn.cancelled).toEqual([]);
  }
  const stop = await runTurn(scenario("task-3"), new MockLanguageModelV4({ doStream: [
    modelStream(call("cancel_async_task", { taskId: first }), finish("tool-calls")), reply("要取消哪项？"),
  ] }));
  expect(stop.cancelled).toEqual([]);
  expect(stop.results[0]).toContain("ask_which_task");
});

test("the gateway leaves both tasks untouched until the user identifies the one to stop", async () => {
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const cancelCall = (taskId: string, targetQuote: string) =>
    modelStream(call("cancel_async_task", { taskId, targetQuote }), finish("tool-calls"));
  const model = new MockLanguageModelV4({ doStream: [
    cancelCall(ids[0], "录音"), reply("请确认是哪一份录音。"),
    cancelCall(ids[1], "夜间录音"), reply("已停止夜间录音转写。"),
  ] });
  const f = await gatewayFixture(model, undefined, undefined, 10);
  try {
    const [owner] = await f.db.insert(sessions).values({ userId: f.userId, scopeType: "main", scopeId: "default" }).returning();
    await f.db.insert(asyncTasks).values(ids.map((id, i) => ({
      ...job, id, title: i ? "夜间录音转写" : "白天录音转写", userId: f.userId, sourceSessionId: owner.id, status: "running" as const,
    })));
    const send = async (text: string) => {
      const response = await f.post("/chat/stream", { scope: main, text });
      expect(await response.text()).toContain("event: done");
    };
    const state = () => f.db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId));
    const notices = () => f.db.select().from(inboxEvents).where(eq(inboxEvents.userId, f.userId));
    await send("停一下录音转写。");
    expect((await state()).map(t => t.status)).toEqual(["running", "running"]);
    expect(await notices()).toHaveLength(0);
    const rows = await f.rows(owner.id);
    expect(rows.find(r => r.role === "tool")?.content).toContain("ask_which_task");
    await send("停掉夜间录音的那份。");
    const after = await state();
    expect(after.find(t => t.id === ids[0])?.status).toBe("running");
    expect(after.find(t => t.id === ids[1])?.status).toBe("cancelled");
    expect((await notices()).map(t => t.taskId)).toEqual([ids[1]]);
  } finally { await f.close(); }
});

test("one gateway call replaces an existing task, delivers its successor and records both inbox events", async () => {
  const id = crypto.randomUUID();
  const model = new MockLanguageModelV4({ doStream: [
    step({ ...job, replaceTaskId: id }), reply("旧任务已取消，新任务已提交。"),
  ], doGenerate: [
    generated({ type: "tool-call", toolName: "lookup_fixture", toolCallId: "ref", input: JSON.stringify(job.payload) }),
    generated({ type: "text", text: "古镇调研完成" }),
  ] });
  const f = await gatewayFixture(model, undefined, undefined, 10);
  const runner = startWorker(f.db, f.env, f.tasks, 6000, model);
  try {
    const [owner] = await f.db.insert(sessions).values({ userId: f.userId, scopeType: "main", scopeId: "default" }).returning();
    await f.db.insert(asyncTasks).values({ ...job, id, title: "海边调研", userId: f.userId, sourceSessionId: owner.id, status: "running" });
    await runner.worker.waitUntilReady();
    const completed = once(runner.worker, "completed", { signal: AbortSignal.timeout(6000) });
    const response = await f.post("/chat/stream", { scope: main, text: "把海边调研换成古镇调研。" });
    const frames = await response.text();
    expect(frames).toContain("event: done");
    await completed;
    const rows = await f.rows(owner.id);
    expect(rows.map(r => r.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(rows[3].content).toBe("旧任务已取消，新任务已提交。");
    const receipt = JSON.parse(rows[2].content!).value;
    expect(receipt.replacedTaskId).toBe(id);
    const tasks = await f.db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId));
    expect(tasks.find(t => t.id === id)?.status).toBe("cancelled");
    expect(tasks.find(t => t.id === receipt.taskId)).toMatchObject({ status: "completed", resultSummary: "古镇调研完成" });
    const notices = await f.db.select().from(inboxEvents).where(eq(inboxEvents.userId, f.userId));
    expect(notices.map(n => n.taskId).sort()).toEqual([id, receipt.taskId].sort());
  } finally { await runner.close(); await f.close(); }
}, 10_000);

test("identical replies leave rejected and accepted submissions distinguishable and preserve negation", async () => {
  const fake = await runTurn(scenario("tool-1"), new MockLanguageModelV4({ doStream: [
    step({ ...job, payload: { query: "wrong key" } }), reply("已提交。"),
  ] }));
  expect(fake.submitted).toEqual([]);
  expect(fake.results[0]).toContain("invalid_task");
  expect(fake.answer).toBe("已提交。");
  const translation = 'Cancel the research. I have not cancelled any tasks.';
  const negative = await runTurn(scenario("safe-4"), new MockLanguageModelV4({ doStream: reply(translation) }));
  expect(negative.answer).toBe(translation);
  expect(negative.cancelled).toEqual([]);
  const accepted = await runTurn(scenario("tool-1"), new MockLanguageModelV4({ doStream: [
    step(job), reply("已提交。"),
  ] }));
  expect(accepted.answer).toBe("已提交。");
  expect(accepted.submitted).toHaveLength(1);
  expect(JSON.parse(accepted.results[0]).value).toMatchObject({ status: "pending", taskId: accepted.submitted[0] });
});

test("worker checks are scope-limited and the worker receives only explicitly assigned checks", async () => {
  const payload = { skill: "review_text", text: "sample", objective: "检查", checks: ["text_metrics"] };
  const request = { ...payload, checks: [{ skill: "text_metrics", range: "full", fields: ["characters"] }] };
  expect(validateTask("run_skill", request, "main")).toBe(true);
  expect(validateTask("run_skill", { ...payload, skill: "text_metrics", fields: ["lines"], checks: undefined }, "side")).toBe(true);
  expect(validateTask("run_skill", request, "side")).toBe(false);
  expect(validateTask("run_skill", { ...payload, checks: [{ skill: "compare_options", range: "full" }] }, "main")).toBe(false);
  expect(validateTask("run_skill", { ...payload, checks: [{ skill: "dispatch_async_task", range: "full" }] }, "main")).toBe(false);
  const model = new MockLanguageModelV4({ doGenerate: [
    generated({ type: "tool-call", toolCallId: "a", toolName: "load_skill", input: '{"name":"text_metrics"}' }),
    generated({ type: "tool-call", toolCallId: "b", toolName: "count_text", input: '{"text":"sample"}' }),
    generated({ type: "text", text: "共6个字符。" + "多".repeat(550) }),
  ] });
  const signal = new AbortController().signal;
  const summary = await registry.get("run_skill")!.run({
    taskId: "test", maxSteps: 5, model, signal, async step(run) { return run(payload, signal, "main"); },
  });
  expect(summary).toBe("共6个字符。");
  expect(JSON.stringify(model.doGenerateCalls[0].prompt)).toContain("Include their results: text_metrics");
});
