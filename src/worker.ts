import { startDreamWorker } from "./workers/dreaming";
import { readWorkerEnv } from "./config/env";
import { connectDatabase } from "./db";
import { inferenceServices } from "./gateway/runtime";
import { startProactive } from "./proactive/worker";
import { startTracing } from "./llm/telemetry";
import { startWorkerCron } from "./workers/cron";
import { connectRedis, taskQueue } from "./workers/queue";
import { startWorker } from "./workers/runner";

const env = readWorkerEnv();
const stopTracing = startTracing(env);
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(env);
const tasks = taskQueue(env, redis);
const services = inferenceServices(env, redis, db);
const dreams = startDreamWorker({ db, redis, prefix: env.REDIS_PREFIX, adapter: services.adapter,
  config: services.dreamConfig, model: services.models[services.dreamConfig.model] });
await dreams?.ready;
const { worker, close: closeWorker } = startWorker(db, env, tasks, undefined, services.models.primary);
await Promise.all([tasks.queue.waitUntilReady(), worker.waitUntilReady()]);
const gate = startProactive({ config: services.proactive, guardrails: services.guardrails, db, redis,
  prefix: env.REDIS_PREFIX, model: services.models.gate, discoveryModel: services.models.discovery, fallback: services.models.fallback,
  memory: services.memory, dispatch: tasks.dispatch });
await gate.worker.waitUntilReady();
const stopCron = startWorkerCron(db, tasks, { ...services, db, redis, prefix: env.REDIS_PREFIX });
console.info("worker_ready");

async function shutdown() {
  stopCron();
  await dreams?.close();
  await gate.close();
  await closeWorker();
  await tasks.queue.close();
  redis.disconnect();
  await Promise.all([close(), stopTracing()]);
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
