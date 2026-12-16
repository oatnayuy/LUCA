import { expect, test } from "bun:test";
import { originalUserText } from "../context/untrusted";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { MockLanguageModelV4, call, finish, modelStream, reply } from "./model";

test("rapid posts merge across gateways, abort a partial tool call and replay after disconnect", async () => {
  const model = new MockLanguageModelV4({
    doStream: [
      modelStream(
        { type: "text-start", id: "partial" },
        { type: "text-delta", id: "partial", delta: "partial" },
        { type: "text-end", id: "partial" },
        { type: "tool-input-start", id: "pending-tool", toolName: "quick_ping" },
        5000, call("quick_ping", {}, "pending-tool"), finish("tool-calls"),
      ),
      modelStream(
        { type: "text-start", id: "reply" },
        { type: "text-delta", id: "reply", delta: "second " },
        250, { type: "text-delta", id: "reply", delta: "reply" },
        { type: "text-end", id: "reply" }, finish(),
      ),
    ],
  });
  const fixture = await gatewayFixture(model);
  const replica = fixture.addServer();
  try {
    const first = sse(await fixture.post("/chat/stream", { scope: main, text: "one" }));
    const { data: batch } = await first.next("ready");
    await Bun.sleep(150);
    const second = sse(await fixture.post("/chat/stream", { scope: main, text: "two" }, replica));
    expect((await second.next("ready")).data.generationId).toBe(batch.generationId);
    await second.close();
    const third = sse(await fixture.post("/chat/stream", { scope: main, text: "three" }));
    expect((await third.next("ready")).data.generationId).toBe(batch.generationId);
    await third.close();
    expect((await first.next("delta")).data.text).toBe("partial");
    expect(model.doStreamCalls).toHaveLength(1);

    const start = performance.now();
    const next = sse(await fixture.post("/chat/stream", { scope: main, text: "four" }, replica));
    const { data: nextBatch } = await next.next("ready");
    expect(nextBatch.generationId).not.toBe(batch.generationId);
    await first.next("interrupted");
    expect(performance.now() - start).toBeLessThan(1800);
    await first.close();

    const delta = await next.next("delta");
    expect(delta.data.text).toBe("second ");
    await next.close();
    const unauthorized = await fixture.get(`/chat/stream?generationId=${nextBatch.generationId}`,
      await fixture.headersFor(crypto.randomUUID()));
    expect(unauthorized.status).toBe(404);
    const replay = sse(await fixture.get(`/chat/stream?generationId=${nextBatch.generationId}&lastEventId=${delta.id}`));
    expect((await replay.next("delta")).data.text).toBe("reply");
    await replay.next("done");
    await replay.close();

    const rows = await fixture.rows(batch.sessionId);
    expect(rows.map(({ role, status }) => [role, status])).toEqual([
      ["user", "done"], ["assistant", "interrupted"], ["user", "done"], ["assistant", "done"],
    ]);
    expect(originalUserText(rows[0].content!)).toBe("one\ntwo\nthree");
    expect(rows[1].content).toBe("partial");
    expect(rows[1].toolCalls).toBeNull();
    expect(rows[3].content).toBe("second reply");
    expect(model.doStreamCalls).toHaveLength(2);
  } finally {
    await fixture.close();
  }
}, 12_000);

test("chat stays responsive during a worker job and delivers scoped online and inbox results", async () => {
  let cancellation = "";
  const model = new MockLanguageModelV4({ async doStream({ prompt }) {
    const latest = prompt.findLast(({ role }) => role === "user");
    const text = JSON.stringify(latest);
    if (prompt.at(-1)?.role === "tool") return reply("Acknowledged");
    if (text.includes("start research")) return modelStream(call("dispatch_async_task", {
      taskType: "mock_slow_research", title: "Research", payload: { topic: "undisturbed" },
    }), finish("tool-calls"));
    if (text.includes("cancel research")) return modelStream(call("cancel_async_task", { taskId: cancellation }), finish("tool-calls"));
    return reply("Chat is responsive");
  } });
  const fixture = await gatewayFixture(model);
  const { startWorker } = await import("../workers/runner");
  const runner = startWorker(fixture.db, fixture.env, fixture.tasks);
  const userTasks = async () => (await (await fixture.get("/tasks")).json()).tasks;
  async function chat(text: string) {
    const started = performance.now();
    const stream = sse(await fixture.post("/chat/stream", { scope: main, text }));
    await stream.next("ready");
    const { data } = await stream.next("delta");
    await stream.next("done");
    await stream.close();
    expect(performance.now() - started).toBeLessThan(2000);
    return data.text;
  }

  try {
    await runner.worker.waitUntilReady();
    expect(await chat("start research")).toBe("Acknowledged");
    const [running] = await userTasks();
    cancellation = running.id;
    expect(["pending", "running"]).toContain(running.status);

    expect(await chat("hello while the Worker runs")).toBe("Chat is responsive");
    await chat("cancel research");
    expect((await userTasks())[0].status).toBe("cancelled");
    const offline = await (await fixture.get("/inbox")).json();
    expect(offline.events).toHaveLength(1);
    expect(offline.events[0].id).toBe(cancellation);
    expect((await (await fixture.post("/inbox/ack", { taskIds: [cancellation] })).json()).acknowledged).toEqual([cancellation]);

    const online = sse(await fixture.get("/events"));
    await chat("start research again");
    const completed = (await online.next("task")).data;
    expect(completed.status).toBe("completed");
    expect(completed.resultSummary).toBe("Mock research complete: undisturbed");
    expect(completed.payload).toBeUndefined();
    expect(completed.errorMessage).toBeUndefined();
    await online.close();
    expect((await (await fixture.get("/inbox")).json()).events.map((task: { id: string }) => task.id))
      .toEqual([completed.id]);
  } finally {
    await runner.close();
    await fixture.close();
  }
}, 18_000);

test("an expired generation lease preserves buffered text without replaying the model", async () => {
  const model = new MockLanguageModelV4({
    doStream: modelStream(
      { type: "text-start", id: "partial" },
      { type: "text-delta", id: "partial", delta: "durable partial" },
      5000, { type: "text-end", id: "partial" }, finish(),
    ),
  });
  const fixture = await gatewayFixture(model);
  try {
    fixture.addServer();
    const stream = sse(await fixture.post("/chat/stream", { scope: main, text: "recover this" }));
    const { data: batch } = await stream.next("ready");
    await stream.next("delta");

    const prefix = fixture.env.REDIS_PREFIX;
    await fixture.redis.multi()
      .del(`${prefix}:lease:${batch.sessionId}`)
      .zadd(`${prefix}:debounce:running`, Date.now() - 1000, batch.sessionId)
      .exec();
    await stream.next("interrupted");
    await stream.close();

    const rows = await fixture.rows(batch.sessionId);
    expect(rows.map(({ role, status }) => [role, status])).toEqual([
      ["user", "done"], ["assistant", "interrupted"],
    ]);
    expect(rows[1].content).toBe("durable partial");
    expect(model.doStreamCalls).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, 8000);

test("a finished dispatch pair is committed before the next model step can be interrupted", async () => {
  const model = new MockLanguageModelV4({
    doStream: [
      modelStream(call("dispatch_async_task", {
        taskType: "mock_slow_research", title: "Durable test", payload: {},
      }, "durable-call"), finish("tool-calls")),
      modelStream(
        { type: "text-start", id: "partial" },
        { type: "text-delta", id: "partial", delta: "partial reply" },
        5000, { type: "text-end", id: "partial" }, finish(),
      ),
      reply("next turn"),
    ],
  });
  const fixture = await gatewayFixture(model);
  try {
    const first = sse(await fixture.post("/chat/stream", { scope: main, text: "Dispatch" }));
    const { data: batch } = await first.next("ready");
    await first.next("delta");
    const before = await fixture.rows(batch.sessionId);
    expect(before.map(({ role, status }) => [role, status])).toEqual([
      ["user", "done"], ["assistant", "done"], ["tool", "done"],
    ]);

    const second = sse(await fixture.post("/chat/stream", { scope: main, text: "Interrupt" }));
    await first.next("interrupted");
    await first.close();
    await second.next("done");
    await second.close();

    const rows = await fixture.rows(batch.sessionId);
    expect(rows[1].toolCalls?.[0].toolCallId).toBe("durable-call");
    expect(rows[2].toolCallId).toBe("durable-call");
    expect(rows[3]).toMatchObject({ role: "assistant", status: "interrupted", content: "partial reply", toolCalls: null });
    expect(rows.filter(({ role }) => role === "tool")).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, 8000);

test("replay closes at a later cursor or expired stream and rate-limit failures allow reads", async () => {
  const fixture = await gatewayFixture(new MockLanguageModelV4({ doStream: reply("okay") }));
  const id = crypto.randomUUID();
  const meta = `${fixture.env.REDIS_PREFIX}:generation:${id}`;
  const stream = `${fixture.env.REDIS_PREFIX}:stream:${id}`;
  try {
    await fixture.redis.hset(meta, { userId: fixture.userId, sessionId: crypto.randomUUID(), terminalId: "9-2" });
    await fixture.redis.xadd(stream, "9-2", "type", "done", "data", "{}");
    const response = await fixture.get(`/chat/stream?generationId=${id}&lastEventId=10-0`);
    expect(await Promise.race([response.text(), Bun.sleep(1000).then(() => "timed out")])).toContain("ready");

    await fixture.redis.del(stream);
    const expired = await fixture.get(`/chat/stream?generationId=${id}`);
    expect(await Promise.race([expired.text(), Bun.sleep(1000).then(() => "timed out")])).toContain("ready");

    const evaluate = fixture.redis.eval.bind(fixture.redis);
    fixture.redis.eval = ((...args: unknown[]) => {
      if (String(args[0]).includes("INCR")) return Promise.reject(new Error("Transient limiter failure"));
      return Reflect.apply(evaluate, fixture.redis, args);
    }) as typeof fixture.redis.eval;
    expect((await fixture.get("/tasks")).status).toBe(200);
  } finally {
    await fixture.close();
  }
});

test("blocked output never enters Hindsight even after safe text was emitted", async () => {
  let ingested = 0;
  const fixture = await gatewayFixture(new MockLanguageModelV4({ doStream: modelStream(
    { type: "text-start", id: "answer" },
    { type: "text-delta", id: "answer", delta: "safe" },
    { type: "text-delta", id: "answer", delta: "blocked" },
    { type: "text-end", id: "answer" }, finish(),
  ) }), {
    async recall() { return ""; }, async getSnapshot() { return ""; }, async flush() {},
    ingestTurnAsync() { ingested++; },
  }, { input: () => true, output: (delta) => delta !== "blocked" });
  try {
    const stream = sse(await fixture.post("/chat/stream", { scope: main, text: "test" }));
    await stream.next("ready");
    expect((await stream.next("delta")).data.text).toBe("safe");
    await stream.next("interrupted");
    await stream.close();
    expect(ingested).toBe(0);
  } finally {
    await fixture.close();
  }
});
