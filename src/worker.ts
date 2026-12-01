import { readWorkerEnv } from "./config/env";
import { connectDatabase } from "./db";
import { inferenceServices } from "./gateway/runtime";
import { createTriggerQueue, startTriggerWorker } from "./proactive/triggers";
import { startTracing } from "./llm/telemetry";
import { startWorkerCron } from "./workers/cron";
import { connectRedis, taskQueue } from "./workers/queue";
import { startWorker } from "./workers/runner";

const env = readWorkerEnv();
const stopTracing = startTracing(env);
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(env);
const tasks = taskQueue(env, redis);
const services = inferenceServices(env);
const { worker, close: closeWorker } = startWorker(db, env, tasks, undefined, services.models.primary);
await Promise.all([tasks.queue.waitUntilReady(), worker.waitUntilReady()]);
const triggers = createTriggerQueue(redis, env.REDIS_PREFIX);
const gate = startTriggerWorker({ db, redis, prefix: env.REDIS_PREFIX, model: services.models.gate,
  memory: services.memory, dispatch: tasks.dispatch });
await gate.worker.waitUntilReady();
const stopCron = startWorkerCron(db, tasks, { ...services, db, redis, prefix: env.REDIS_PREFIX },
  { emitTriggerEvent: triggers.emitTriggerEvent, inspectors: [] });
console.info("worker_ready");

async function shutdown() {
  stopCron();
  await gate.close();
  await triggers.queue.close();
  await closeWorker();
  await tasks.queue.close();
  redis.disconnect();
  await Promise.all([close(), stopTracing()]);
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
