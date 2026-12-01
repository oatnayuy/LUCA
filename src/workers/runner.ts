import { startObservation } from "@langfuse/tracing";
import { Worker } from "bullmq";
import { and, eq, inArray } from "drizzle-orm";
import Redis from "ioredis";
import type { CoreEnv } from "../config/env";
import type { Database } from "../db";
import { asyncTasks } from "../db/schema";
import { finishTask } from "../db/tasks";
import type { ModelV4 } from "../llm/provider";
import { untilAborted } from "../llm/abort";
import type { TaskJob, taskQueue } from "./queue";
import { registry } from "./registry";

const maxSteps = 8;
const lockDuration = 90_000;

export function startWorker(
  db: Database,
  env: Pick<CoreEnv, "REDIS_URL">,
  taskQueueConfig: ReturnType<typeof taskQueue>,
  timeoutMs = 60_000,
  model?: ModelV4,
) {
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  redis.on("error", () => console.error("worker_redis_connection_error"));
  const worker = new Worker<TaskJob>(taskQueueConfig.name, async (job, token) => {
    const { taskId } = job.data;
    const [task] = await db.update(asyncTasks).set({ status: "running", updatedAt: new Date() })
      .where(and(eq(asyncTasks.id, taskId), inArray(asyncTasks.status, ["pending", "running"])))
      .returning();
    if (!task) return;

    const metadata = { taskId, sessionId: task.sourceSessionId, taskType: task.taskType };
    const span = startObservation("worker.run", { metadata }, { parentSpanContext: job.data.trace });
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(new DOMException("Worker timed out", "TimeoutError")), timeoutMs);
    let steps = 0;
    let outcome: Parameters<typeof finishTask>[2];
    try {
      const handler = registry.get(task.taskType);
      if (!handler) throw new Error("Task handler unavailable");
      const summary = await untilAborted(handler.run({
        taskId,
        model, trace: span.otelSpan.spanContext(),
        signal,
        maxSteps,
        async step(run) {
          signal.throwIfAborted();
          if (++steps > maxSteps) throw new Error("Worker step limit exceeded");
          const [current] = await db.select({ status: asyncTasks.status })
            .from(asyncTasks).where(eq(asyncTasks.id, taskId));
          if (current?.status !== "running") {
            controller.abort();
            throw signal.reason;
          }
          signal.throwIfAborted();
          return run(task.payload, signal);
        },
      }), signal);
      outcome = { status: "completed", resultSummary: Array.from(summary.trim()).slice(0, 500).join("") };
    } catch {
      outcome = signal.reason?.name === "AbortError"
        ? { status: "cancelled" }
        : { status: "failed", errorMessage: signal.aborted ? "Worker timed out" : "Worker handler failed" };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }

    try {
      if (!token || !await job.extendLock(token, lockDuration)) throw new Error("Worker lost job ownership");
      if (await finishTask(db, task, outcome)) {
        void taskQueueConfig.dispatch.notify(task.userId)
          .catch(() => console.error("task_signal_failed", { taskId }));
      }
      span.update({ metadata: { ...metadata, status: outcome.status, steps } });
      if (outcome.status === "failed") span.update({ level: "ERROR", statusMessage: outcome.errorMessage });
      console.info("worker_finished", { taskId, sessionId: task.sourceSessionId, status: outcome.status, steps });
    } catch (error) {
      span.update({ level: "ERROR", statusMessage: "Task state could not be committed" });
      throw error;
    } finally {
      span.end();
    }
  }, {
    connection: redis, prefix: taskQueueConfig.prefix, concurrency: 8, lockDuration,
  });
  worker.on("error", () => console.error("worker_error"));
  worker.on("failed", (job) => console.error("worker_job_retry", { taskId: job?.data.taskId }));

  return {
    worker,
    async close() {
      await worker.close();
      redis.disconnect();
    },
  };
}
