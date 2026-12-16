import { Queue, Worker } from "bullmq";
import { and, asc, eq, lte } from "drizzle-orm";
import { followUps } from "../db/schema";
import { pendingDiscovery, runDiscovery, type DiscoveryReader } from "./discoveryWorker";
import { runFollowUp } from "./run";
import type { Runtime } from "./run";
import { scheduleInspection } from "./schedule";
import { queueName } from "./triggers";
import type { TriggerEvent } from "./triggers";

type Wake = { id: string; revision: number };
type JobData = { event: TriggerEvent } | Wake | { discover: string };

// The database is authoritative. A lost enqueue or process restart is repaired by the next scan.
export function startProactive(options: Runtime & { discoveryModel?: Runtime["model"]; readers?: Record<string, DiscoveryReader> }) {
  const { db, prefix, redis, config } = options;
  const connection = redis.duplicate({ maxRetriesPerRequest: null, commandTimeout: undefined, enableOfflineQueue: true });
  const queue = new Queue<JobData>(queueName, { prefix: prefix + ":bull", connection: redis });
  queue.on("error", () => console.error("proactive_queue_error"));
  async function scan() {
    if (!config.enabled) return;
    const rows = await db.select({ id: followUps.id, revision: followUps.revision }).from(followUps)
      .where(and(eq(followUps.namespace, prefix), eq(followUps.state, "ready"), lte(followUps.nextAt, options.now?.() ?? new Date())))
      .orderBy(asc(followUps.nextAt)).limit(100);
    if (rows.length) await queue.addBulk(rows.map(data => ({ name: "wake", data, opts: {
      jobId: "wake-" + data.id + "-" + data.revision, attempts: 3, backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: true, removeOnFail: true,
    } })));
    const due = await pendingDiscovery(db, prefix, config, options.now?.() ?? new Date());
    if (due.length) await queue.addBulk(due.map(({ sessionId }) => ({
      name: "discover", data: { discover: sessionId },
      opts: { jobId: "discover-" + sessionId, attempts: 3, backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: true, removeOnFail: true },
    })));
  }
  const worker = new Worker<JobData>(queueName, async job => {
    if ("discover" in job.data) {
      const result = await runDiscovery({ ...options, model: options.discoveryModel ?? options.model }, job.data.discover);
      return result?.batch.length;
    }
    if ("event" in job.data) {
      const row = await scheduleInspection(db, prefix, config, job.data.event, options.now?.());
      if (row) await scan();
      return row?.id;
    }
    const { id, revision } = job.data;
    try {
      return await runFollowUp(options, id, revision);
    } catch (error) {
      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        await db.update(followUps).set({ state: "failed", updatedAt: new Date() }).where(and(
          eq(followUps.id, id), eq(followUps.namespace, prefix), eq(followUps.revision, revision), eq(followUps.state, "ready")));
      }
      throw error;
    }
  }, { connection, prefix: prefix + ":bull", concurrency: 8 });
  worker.on("error", () => console.error("proactive_worker_error"));
  worker.on("failed", job => console.warn("proactive_failed", { jobId: job?.id }));
  let pending: Promise<void> | undefined;
  function tick() {
    pending ??= scan().catch(() => console.warn("proactive_scan_failed")).finally(() => { pending = undefined; });
  }
  tick();
  const timer = setInterval(tick, config.pollMs);
  return { worker, scan, async close() {
    clearInterval(timer);
    await pending;
    await worker.close();
    await queue.close();
    connection.disconnect();
  } };
}
