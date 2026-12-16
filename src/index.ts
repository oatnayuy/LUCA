import { readGatewayEnv } from "./config/env";
import { connectDatabase } from "./db";
import { runtimeGateway } from "./gateway/runtime";
import { startTracing } from "./llm/telemetry";
import { connectRedis, taskQueue } from "./workers/queue";

const env = readGatewayEnv();
const stopTracing = startTracing(env);
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(env);
const tasks = taskQueue(env, redis);
await tasks.queue.waitUntilReady();

const { gateway, memory } = runtimeGateway(env, db, redis, tasks.dispatch);

const stopTopics = memory.startTopicProcessing();
const server = Bun.serve({ hostname: env.HOST, port: env.PORT, fetch: gateway.app.fetch, idleTimeout: 30 });
console.info("gateway_ready", { port: server.port });

async function shutdown() {
  await server.stop(true);
  await gateway.close();
  stopTopics();
  await memory.drain();
  await tasks.queue.close();
  redis.disconnect();
  await Promise.all([close(), stopTracing()]);
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
