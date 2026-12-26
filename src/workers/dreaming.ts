import { Queue, Worker } from "bullmq";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import type Redis from "ioredis";
import type { Database } from "../db";
import { dreamRuns, dreamSources, messages, sessions } from "../db/schema";
import { measureGeneration } from "../llm/provider";
import type { ModelV4 } from "../llm/provider";
import type { DreamConfig, Mode } from "../memory/dreaming/config";
import { runMemoryDream } from "../memory/dreaming/cycle";
import { legacyMemoryKey } from "../memory/scope";
import type { MemoryAdapter } from "../memory/store";

type Options = {
  db: Database; redis: Redis; prefix: string; adapter: MemoryAdapter; config: DreamConfig; model: ModelV4;
};
type Job = { sessionId: string; mode: Mode };

export function startDreamWorker(options: Options) {
  const { db, redis, prefix, config, model } = options;
  if (!config.enabled || !config.scopes.length) return;
  const name = "memory-maintenance";
  const bull = prefix + ":bull";
  const queue = new Queue<Job>(name, { connection: redis, prefix: bull, defaultJobOptions: {
    attempts: config.attempts, backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: true, removeOnFail: true,
  } });
  const connection = redis.duplicate({ maxRetriesPerRequest: null, commandTimeout: undefined, enableOfflineQueue: true });
  const worker = new Worker<Job>(name, async ({ data }) => {
    const result = await runMemoryDream({ ...options, ...data, model: measureGeneration(model, "llm.dreaming", data) });
    console.info("memory_maintenance_finished", { mode: data.mode, status: result.status, edits: result.edits,
      refreshes: result.pages - result.reused, retries: result.retries, unresolvedPages: result.unresolvedPages,
      unverifiedPages: result.unverifiedPages });
    return result;
  }, { connection, prefix: bull, concurrency: config.concurrency });
  worker.on("error", () => console.error("memory_worker_error"));
  queue.on("error", () => console.error("memory_queue_error"));
  worker.on("failed", job => console.warn("memory_maintenance_failed", { mode: job?.data.mode }));

  async function schedule(mode: Mode) {
    if (!config[mode].enabled) return;
    // A bounded run can leave topic work after all new turns have been reviewed.
    const unfinished = sql`coalesce((select (checkpoint ->> 'more')::boolean from ${dreamRuns}
      where partition = ${dreamSources.partition} and mode = ${mode} and status = 'done'
      order by created_at desc limit 1), false)`;
    const rows = await db.selectDistinct({ id: sessions.id, userId: sessions.userId, scopeType: sessions.scopeType,
      partition: dreamSources.partition }).from(sessions)
      .innerJoin(messages, eq(messages.sessionId, sessions.id))
      .innerJoin(dreamSources, eq(dreamSources.messageId, messages.id))
      .where(and(inArray(sessions.scopeType, config.scopes),
        lt(sessions.updatedAt, new Date(Date.now() - config[mode].idleMinutes * 60_000)),
        mode === "daily" ? or(eq(dreamSources.reviewed, false), unfinished) : undefined));
    for (const row of rows) {
      if (row.partition !== legacyMemoryKey(prefix, row)) continue;
      await queue.add(mode, { mode, sessionId: row.id }, { jobId: mode + "-" + row.id });
    }
  }
  const jobs = (["daily", "deep"] as const).filter(m => config[m].enabled).map(mode =>
    Bun.cron(config[mode].cron, async () => {
      try { await schedule(mode); } catch { console.warn("memory_schedule_failed", { mode }); }
    }));
  return { schedule, ready: worker.waitUntilReady(), async close() {
    for (const job of jobs) job.stop();
    await worker.close();
    await queue.close();
    connection.disconnect();
  } };
}
