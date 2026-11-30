import type Redis from "ioredis";
import type { GatewayEnv } from "../config/env";
import { summarizeWith } from "../context/compactor";
import type { Database } from "../db";
import { createModels, measureSummary } from "../llm/provider";
import { createHonchoMemory } from "../memory/honcho";
import type { TaskDispatch } from "../orchestrator/controlTools";
import { guardrails } from "./guardrails";
import { createGateway } from "./http";

export function runtimeGateway(env: GatewayEnv, db: Database, redis: Redis, dispatch: TaskDispatch) {
  const models = createModels(env);
  const memory = createHonchoMemory({
    workspaceId: env.HONCHO_WORKSPACE_ID, apiKey: env.HONCHO_API_KEY, baseURL: env.HONCHO_BASE_URL,
  });
  const gateway = createGateway({
    db, redis, prefix: env.REDIS_PREFIX, memory, models,
    summarize: (metadata, parent) => summarizeWith(measureSummary(models.summary, metadata, parent)),
    threshold: env.CONTEXT_THRESHOLD_TOKENS, keepRecentTokens: env.KEEP_RECENT_TOKENS,
    dispatch, guardrails, authSecret: env.AUTH_SECRET,
  });
  return { gateway, memory };
}
