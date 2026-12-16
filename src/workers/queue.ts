import { Queue } from "bullmq";
import Redis from "ioredis";
import { and, asc, inArray, lt, sql } from "drizzle-orm";
import type { CoreEnv } from "../config/env";
import type { Database } from "../db";
import { asyncTasks } from "../db/schema";
import { claimableTask } from "../db/tasks";
import type { TraceParent } from "../llm/telemetry";
import type { TaskDispatch } from "../orchestrator/controlTools";
import { registry, validateTask } from "./registry";

export type TaskJob = { taskId: string; trace?: TraceParent };

type RedisConfig = Pick<CoreEnv, "REDIS_URL" | "REDIS_PREFIX">;

export function connectRedis(config: RedisConfig) {
  const redis = new Redis(config.REDIS_URL, {
    connectTimeout: 5000,
    commandTimeout: 1500,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
  });
  redis.on("error", () => console.error("redis_connection_error"));
  return redis;
}

export function eventChannel(prefix: string, userId: string) {
  return `${prefix}:events:${userId}`;
}

export function taskQueue(config: RedisConfig, redis: Redis, handlers = registry) {
  const prefix = `${config.REDIS_PREFIX}:bull`;
  const name = "async-tasks";
  const queue = new Queue<TaskJob>(name, {
    prefix,
    connection: redis,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 500 },
      removeOnComplete: true,
      removeOnFail: { count: 2000 },
    },
  });
  queue.on("error", () => console.error("task_queue_error"));

  const enqueue = async (taskId: string, trace?: TraceParent) => {
    await queue.add("run", { taskId, trace }, { jobId: taskId });
  };

  const dispatch: TaskDispatch = {
    handlers, types: [...handlers.keys()].sort(),
    validate: (type, payload, scope) => validateTask(type, payload, scope, handlers),
    enqueue,
    async notify(userId) { await redis.publish(eventChannel(config.REDIS_PREFIX, userId), "task"); },
  };

  return {
    queue, dispatch, prefix, name, handlers,
    async reconcile(db: Database) {
      const tasks = await db.select({ id: asyncTasks.id }).from(asyncTasks)
        .where(and(inArray(asyncTasks.taskType, dispatch.types), claimableTask(),
          lt(asyncTasks.updatedAt, sql`now() - interval '15 seconds'`)))
        .orderBy(asc(asyncTasks.updatedAt), asc(asyncTasks.id));
      for (const { id } of tasks) {
        const job = await queue.getJob(id);
        if (!job) await enqueue(id);
        else if (await job.isFailed()) await job.retry("failed", { resetAttemptsMade: true, resetAttemptsStarted: true });
      }
    },
  };
}
