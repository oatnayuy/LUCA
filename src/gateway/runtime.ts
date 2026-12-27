import { policy } from "../memory/review/signals";
import { careRecovery, screenCare } from "../proactive/care";
import { parseProactiveConfig } from "../proactive/config";
import { parseDreamConfig } from "../memory/dreaming/config";
import { recordSources, sourceOrder } from "../memory/dreaming/sources";
import type Redis from "ioredis";
import type { GatewayEnv, WorkerEnv } from "../config/env";
import { summarizeWith } from "../context/compactor";
import type { Database } from "../db";
import { createModels, measureGeneration } from "../llm/provider";
import { createHindsightAdapter } from "../memory/hindsight";
import { createMemoryPages } from "../memory/pages";
import { createMemoryService } from "../memory/service";
import type { TraceParent } from "../llm/telemetry";
import type { TaskDispatch } from "../orchestrator/controlTools";
import { createWechatGuardrails, guardrails } from "./guardrails";
import { createGateway } from "./http";

export function inferenceServices(env: WorkerEnv, redis: Redis, db?: Database) {
  const models = createModels(env);
  const proactive = parseProactiveConfig(env.PROACTIVE_CONFIG);
  const filters = env.WECHAT_APP_ID && env.WECHAT_APP_SECRET ? createWechatGuardrails({
    appId: env.WECHAT_APP_ID, appSecret: env.WECHAT_APP_SECRET, redis, fallback: guardrails,
  }) : guardrails;
  const dreamConfig = parseDreamConfig(env.DREAMING_CONFIG);
  const dreaming = env.PAGE_DREAMING ?? "on-demand";
  if (dreamConfig.enabled && dreaming !== "off") throw new Error("Disable legacy Dreaming before using V1");
  const review = !dreamConfig.enabled ? policy.parse(env.DREAMING_V1 ? JSON.parse(env.DREAMING_V1) : {}) : undefined;
  const adapter = createHindsightAdapter({ reviewSnapshots: !!review, db, baseURL: env.HINDSIGHT_BASE_URL, apiKey: env.HINDSIGHT_API_KEY,
    settleMs: dreamConfig.settleMs, pages: dreamConfig.enabled
      ? { ...dreamConfig, order: db && dreamConfig.pageMode === "current" ? sourceOrder(db) : undefined } : undefined });
  const memory = createMemoryService({
    organizer: db && { db, suggestions: true, review, dreaming, baseURL: env.HINDSIGHT_BASE_URL, apiKey: env.HINDSIGHT_API_KEY },
    adapter, topics: db ? {
      record: dreamConfig.enabled ? recordSources(db, dreamConfig.scopes) : undefined,
      recover: proactive.enabled && proactive.discovery?.enabled && proactive.discovery.mode === "care"
        ? careRecovery(db, env.REDIS_PREFIX) : undefined,
      onRetention: proactive.discovery?.mode === "care" ? screenCare(db, env.REDIS_PREFIX, models.discovery, proactive.timeZone) : undefined,
    } : undefined,
    prefix: env.REDIS_PREFIX, redis, model: models.gate,
  });
  return { memory, models, dreamConfig, adapter, proactive, guardrails: filters,
    summarize: (metadata: Record<string, string>, parent?: TraceParent) => summarizeWith(measureGeneration(models.summary, "llm.summary", metadata, parent)),
    threshold: env.CONTEXT_THRESHOLD_TOKENS, keepRecentTokens: env.KEEP_RECENT_TOKENS,
  };
}

export function runtimeGateway(env: GatewayEnv, db: Database, redis: Redis, dispatch: TaskDispatch) {
  const services = inferenceServices(env, redis, db);
  const gateway = createGateway({
    memoryPages: createMemoryPages({ db, dreaming: env.PAGE_DREAMING ?? "on-demand", baseURL: env.HINDSIGHT_BASE_URL, apiKey: env.HINDSIGHT_API_KEY,
      prefix: env.REDIS_PREFIX, redis }),
    ...services, db, redis, prefix: env.REDIS_PREFIX, dispatch, authSecret: env.AUTH_SECRET,
    sideStyle: env.SIDE_STYLE_REFRESH === "turn" ? { mode: "turn" } : undefined,
  });
  return { gateway, ...services };
}
