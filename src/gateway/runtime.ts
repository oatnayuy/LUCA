import type Redis from "ioredis";
import type { GatewayEnv, WorkerEnv } from "../config/env";
import { summarizeWith } from "../context/compactor";
import type { Database } from "../db";
import { createModels, measureSummary } from "../llm/provider";
import { createHonchoMemory } from "../memory/honcho";
import type { TraceParent } from "../llm/telemetry";
import type { TaskDispatch } from "../orchestrator/controlTools";
import { guardrails } from "./guardrails";
import { createGateway } from "./http";

export function inferenceServices(env: WorkerEnv) {
  const models = createModels(env);
  const memory = createHonchoMemory({
    workspaceId: env.HONCHO_WORKSPACE_ID, apiKey: env.HONCHO_API_KEY, baseURL: env.HONCHO_BASE_URL,
  });
  return { memory, models,
    summarize: (metadata: Record<string, string>, parent?: TraceParent) => summarizeWith(measureSummary(models.summary, metadata, parent)),
    threshold: env.CONTEXT_THRESHOLD_TOKENS, keepRecentTokens: env.KEEP_RECENT_TOKENS,
  };
}

export function runtimeGateway(env: GatewayEnv, db: Database, redis: Redis, dispatch: TaskDispatch) {
  const services = inferenceServices(env);
  const gateway = createGateway({
    ...services, db, redis, prefix: env.REDIS_PREFIX, dispatch, guardrails, authSecret: env.AUTH_SECRET,
  });
  return { gateway, ...services };
}
