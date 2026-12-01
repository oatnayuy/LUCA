import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { connectDatabase } from "../db";
import { asyncTasks, inboxEvents, sessions } from "../db/schema";
import { controlTools } from "../orchestrator/controlTools";
import { connectRedis, taskQueue } from "../workers/queue";
import { startWorker } from "../workers/runner";

test("BullMQ runs replacement work, records timeouts, and leaves cancelled work cancelled", async () => {
  const env = {
    REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:16391",
    REDIS_PREFIX: `test-${crypto.randomUUID()}`,
  };
  const { db, close } = connectDatabase(process.env.TEST_DATABASE_URL ?? "postgres://lucabot:lucabot@127.0.0.1:15491/lucabot");
  const userId = crypto.randomUUID();
  const [session] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
  const redis = connectRedis(env);
  const tasks = taskQueue(env, redis);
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
