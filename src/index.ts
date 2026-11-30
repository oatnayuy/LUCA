import { readGatewayEnv } from "./config/env";
import { summarizeWith } from "./context/compactor";
import { connectDatabase } from "./db";
import { guardrails } from "./gateway/guardrails";
import { createGateway } from "./gateway/http";
import { createModels, measureSummary } from "./llm/provider";
import { startTracing } from "./llm/telemetry";
import { createHonchoMemory } from "./memory/honcho";
import { connectRedis, taskQueue } from "./workers/queue";

const env = readGatewayEnv();
const stopTracing = startTracing(env);
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(env);
const tasks = taskQueue(env, redis);
await tasks.queue.waitUntilReady();

const models = createModels(env);
const gateway = createGateway({
  db, redis, prefix: env.REDIS_PREFIX,
  memory: createHonchoMemory({
    workspaceId: env.HONCHO_WORKSPACE_ID, apiKey: env.HONCHO_API_KEY, baseURL: env.HONCHO_BASE_URL,
  }),
  models,
  summarize: (metadata, parent) => summarizeWith(measureSummary(models.summary, metadata, parent)),
  threshold: env.CONTEXT_THRESHOLD_TOKENS, keepRecentTokens: env.KEEP_RECENT_TOKENS,
  dispatch: tasks.dispatch, guardrails, authSecret: env.AUTH_SECRET,
});

const server = Bun.serve({ hostname: env.HOST, port: env.PORT, fetch: gateway.app.fetch, idleTimeout: 30 });
console.info("gateway_ready", { port: server.port });

async function shutdown() {
  await server.stop(true);
  await gateway.close();
  await tasks.queue.close();
  redis.disconnect();
  await Promise.all([close(), stopTracing()]);
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
