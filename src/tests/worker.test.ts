import { fixtureRegistry } from "./taskRegistry";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { connectDatabase } from "../db";
import { asyncTasks, inboxEvents, sessions } from "../db/schema";
import { finishTask } from "../db/tasks";
import { controlTools } from "../orchestrator/controlTools";
import { connectRedis, taskQueue } from "../workers/queue";
import { registry, validateTask, type TaskContext } from "../workers/registry";
import { startWorker } from "../workers/runner";
import { gatewayFixture } from "./gatewayFixture";
import { MockLanguageModelV4, reply } from "./model";

test("production rejects demo handlers even after loading the test registry", () => {
  expect(registry.has("run_skill")).toBe(true);
  for (const name of ["mock_slow_research", "llm_research_fixture"]) {
    expect(registry.has(name)).toBe(false);
    expect(validateTask(name, { topic: "test" }, "main")).toBe(false);
    expect(validateTask(name, { topic: "test" }, "main", fixtureRegistry)).toBe(true);
  }
});

test("two queues sharing a database cannot run the same task twice, but abandoned tasks recover", async () => {
  const f = await gatewayFixture(new MockLanguageModelV4({ doStream: reply("unused") }));
  const [session] = await f.db.insert(sessions).values({ userId: f.userId, scopeType: "main", scopeId: "default" }).returning();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const reclaimed = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let calls = 0;
  const type = "test-" + crypto.randomUUID();
  const abandonedId = crypto.randomUUID();
  const handlers = new Map([[type, { payload: z.object({}), async run({ taskId }: TaskContext) {
    calls++;
    if (calls === 1) {
      started.resolve();
      await release.promise;
    } else if (taskId === abandonedId) {
      reclaimed.resolve();
      await finish.promise;
    }
    return "finished";
  } }]]);
  const queues = ["a", "b"].map(suffix => taskQueue({ ...f.env, REDIS_PREFIX: f.env.REDIS_PREFIX + "-" + suffix }, f.redis, handlers));
  const runners = queues.map(queue => startWorker(f.db, f.env, queue));
  const completed = (index: number) => new Promise<void>(resolve => runners[index].worker.once("completed", () => resolve()));
  try {
    await Promise.all(runners.map(runner => runner.worker.waitUntilReady()));
    const input = { userId: f.userId, sourceSessionId: session.id, taskType: type, payload: {}, title: "work" };
    const [task] = await f.db.insert(asyncTasks).values(input).returning();
    const first = completed(0);
    await queues[0].dispatch.enqueue(task.id);
    await started.promise;
    const second = completed(1);
    await queues[1].dispatch.enqueue(task.id);
    await second;
    expect(calls).toBe(1);
    release.resolve();
    await first;
    const [stale] = await f.db.insert(asyncTasks).values({ ...input, id: abandonedId, status: "running",
      updatedAt: new Date(Date.now() - 180_000) }).returning();
    const recovered = completed(0);
    await queues[0].reconcile(f.db);
    await reclaimed.promise;
    expect(await finishTask(f.db, stale, { status: "completed", resultSummary: "late" }, stale.updatedAt)).toBe(false);
    finish.resolve();
    await recovered;
    expect(calls).toBe(2);
    expect((await f.db.select().from(asyncTasks).where(eq(asyncTasks.id, stale.id)))[0].resultSummary).toBe("finished");
    expect(await f.db.select().from(inboxEvents).where(eq(inboxEvents.userId, f.userId))).toHaveLength(2);
  } finally {
    release.resolve();
    finish.resolve();
    await Promise.all(runners.map(runner => runner.close()));
    for (const { queue } of queues) {
      await queue.obliterate({ force: true });
      await queue.close();
    }
    await f.close();
  }
}, 10_000);

test("BullMQ runs replacement work, records timeouts, and leaves cancelled work cancelled", async () => {
  const env = {
    REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:16391",
    REDIS_PREFIX: `test-${crypto.randomUUID()}`,
  };
  const { db, close } = connectDatabase(process.env.TEST_DATABASE_URL ?? "postgres://lucabot:lucabot@127.0.0.1:15491/lucabot");
  const userId = crypto.randomUUID();
  const [session] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
  const redis = connectRedis(env);
  const tasks = taskQueue(env, redis, fixtureRegistry);
  let runner = startWorker(db, env, tasks);

  const memory = { async recall() { return ""; } };
  const submit = async () => {
    const result = await controlTools(db, session, tasks.dispatch, memory).dispatch_async_task.execute!(
      { taskType: "mock_slow_research", title: "Research", payload: { topic: "original" } },
      { toolCallId: crypto.randomUUID(), messages: [], context: {} },
    );
    if (!("taskId" in result) || !result.taskId) throw new Error("Dispatch failed");
    return result.taskId;
  };

  async function wait(taskId: string, status: string) {
    for (let i = 0; i < 150; i++) {
      const [task] = await db.select().from(asyncTasks).where(eq(asyncTasks.id, taskId));
      if (task.status === status) return task;
      await Bun.sleep(50);
    }
    throw new Error(`Task did not reach ${status}`);
  }

  try {
    await runner.worker.waitUntilReady();
    const cancelled = await submit();
    await wait(cancelled, "running");

    const controls = controlTools(db, session, tasks.dispatch, memory);
    const options = { toolCallId: "control", messages: [], context: {} };
    expect(Object.keys(controls).sort()).toEqual(["cancel_async_task", "dispatch_async_task", "get_task_status", "recall_memory"]);
    await controls.cancel_async_task.execute!({ taskId: cancelled }, options);

    const replacement = await controls.dispatch_async_task.execute!({ taskType: "mock_slow_research",
      title: "Revised research", payload: { topic: "revised" } }, options);
    if (!("taskId" in replacement) || !replacement.taskId) throw new Error("Replacement dispatch failed");
    expect((await wait(replacement.taskId, "completed")).resultSummary).toBe("Mock research complete: revised");
    expect((await wait(cancelled, "cancelled")).resultSummary).toBeNull();
    await runner.close();

    runner = startWorker(db, env, tasks, 100);
    await runner.worker.waitUntilReady();
    const slow = await submit();
    expect((await wait(slow, "failed")).errorMessage).toBe("Worker timed out");
    expect(await db.select().from(inboxEvents).where(eq(inboxEvents.userId, userId))).toHaveLength(3);
  } finally {
    await runner.close();
    await tasks.queue.obliterate({ force: true });
    await tasks.queue.close();
    redis.disconnect();
    await db.delete(inboxEvents).where(eq(inboxEvents.userId, userId));
    await db.delete(asyncTasks).where(eq(asyncTasks.userId, userId));
    await db.delete(sessions).where(eq(sessions.id, session.id));
    await close();
  }
}, 15_000);
