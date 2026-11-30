import { readCoreEnv } from "./config/env";
import { connectDatabase } from "./db";
import { startTracing } from "./llm/telemetry";
import { startWorkerCron } from "./workers/cron";
import { connectRedis, taskQueue } from "./workers/queue";
import { startWorker } from "./workers/runner";

const env = readCoreEnv();
const stopTracing = startTracing(env);
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(env);
const tasks = taskQueue(env, redis);
const { worker, close: closeWorker } = startWorker(db, env, tasks);
await Promise.all([tasks.queue.waitUntilReady(), worker.waitUntilReady()]);
const stopCron = startWorkerCron(db, tasks);
console.info("worker_ready");

async function shutdown() {
  stopCron();
  await closeWorker();
  await tasks.queue.close();
  redis.disconnect();
  await Promise.all([close(), stopTracing()]);
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
