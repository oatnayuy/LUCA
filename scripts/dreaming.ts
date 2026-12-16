import { once } from "node:events";
import { parseArgs } from "node:util";
import { z } from "zod";
import { readWorkerEnv } from "../src/config/env";
import { connectDatabase } from "../src/db";
import { inferenceServices } from "../src/gateway/runtime";
import { measureGeneration } from "../src/llm/provider";
import { startTracing } from "../src/llm/telemetry";
import { runMemoryDream, undoMemoryDream } from "../src/memory/dreaming/cycle";
import { connectRedis } from "../src/workers/queue";

const args = parseArgs({ options: { session: { type: "string" }, mode: { type: "string" }, undo: { type: "string" } } });
const sessionId = z.uuid().parse(args.values.session);
const mode = z.enum(["daily", "deep"]).default("daily").parse(args.values.mode);
const undo = z.uuid().optional().parse(args.values.undo);
const env = readWorkerEnv();
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(env);
const stopTracing = startTracing(env);
try {
  await once(redis, "ready");
  const { models, adapter, dreamConfig: config } = inferenceServices(env, redis, db);
  const opts = { db, redis, adapter, prefix: env.REDIS_PREFIX, config, mode, sessionId,
    model: measureGeneration(models[config.model], "llm.dreaming", { sessionId, mode }) };
  const result = undo ? await undoMemoryDream(opts, undo) : await runMemoryDream(opts);
  console.info("memory_maintenance", result);
} finally {
  redis.disconnect();
  await Promise.all([close(), stopTracing()]);
}
