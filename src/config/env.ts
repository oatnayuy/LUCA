import { z } from "zod";

const url = (...protocols: string[]) =>
  z.url().refine((value) => protocols.includes(new URL(value).protocol));

const databaseUrl = url("postgres:", "postgresql:");
const model = z.string().regex(/^(openai|anthropic|compatible|ark):\S+$/);
const integer = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

export const readDatabaseUrl = () => databaseUrl.parse(process.env.DATABASE_URL);

const core = z.object({
  DATABASE_URL: databaseUrl,
  REDIS_URL: url("redis:", "rediss:"),
  REDIS_PREFIX: z.string().regex(/^[a-zA-Z0-9_-]+$/).default("luca"),
  LANGFUSE_BASE_URL: url("http:", "https:").default("https://cloud.langfuse.com"),
  LANGFUSE_PUBLIC_KEY: z.string().min(1).optional(),
  LANGFUSE_SECRET_KEY: z.string().min(1).optional(),
}).refine((env) => Boolean(env.LANGFUSE_PUBLIC_KEY) === Boolean(env.LANGFUSE_SECRET_KEY),
  "Set both Langfuse keys");

const optionalSecret = z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional());

const listener = z.object({
  PORT: integer(1, 65535).default(3000),
  SIDE_STYLE_REFRESH: z.enum(["frozen", "turn"]).optional(),
  HOST: z.string().min(1).default("127.0.0.1"),
  AUTH_SECRET: z.string().min(32),
});

const inference = z.object({
  LLM_PRIMARY_MODEL: model,
  LLM_FALLBACK_MODEL: model,
  LLM_GATE_MODEL: model.optional(),
  LLM_DISCOVERY_MODEL: model.optional(),
  LLM_SUMMARY_MODEL: model.optional(),
  OPENAI_API_KEY: optionalSecret,
  ANTHROPIC_API_KEY: optionalSecret,
  OPENAI_COMPATIBLE_API_KEY: optionalSecret,
  ARK_API_KEY: optionalSecret,
  ARK_BASE_URL: url("http:", "https:").default("https://ark.cn-beijing.volces.com/api/v3"),
  OPENAI_COMPATIBLE_BASE_URL: url("http:", "https:").optional(),
  HINDSIGHT_BASE_URL: url("http:", "https:").default("http://127.0.0.1:18888"),
  PROACTIVE_CONFIG: z.string().optional(),
  WECHAT_APP_ID: optionalSecret,
  WECHAT_APP_SECRET: optionalSecret,
  DREAMING_V1: z.string().optional(),
  PAGE_DREAMING: z.enum(["off", "on-demand", "idle"]).optional(),
  DREAMING_CONFIG: z.string().optional(),
  HINDSIGHT_API_KEY: optionalSecret,
  CONTEXT_THRESHOLD_TOKENS: integer(1000, 2_000_000).default(80_000),
  KEEP_RECENT_TOKENS: integer(1, 2_000_000).default(20_000),
}).superRefine((env, ctx) => {
  const required = {
    openai: ["OPENAI_API_KEY"],
    anthropic: ["ANTHROPIC_API_KEY"],
    compatible: ["OPENAI_COMPATIBLE_API_KEY", "OPENAI_COMPATIBLE_BASE_URL"],
    ark: ["ARK_API_KEY"],
  } as const;
  for (const selected of new Set([env.LLM_PRIMARY_MODEL, env.LLM_FALLBACK_MODEL, env.LLM_SUMMARY_MODEL, env.LLM_GATE_MODEL, env.LLM_DISCOVERY_MODEL])) {
    if (!selected) continue;
    const provider = selected.split(":")[0] as keyof typeof required;
    for (const key of required[provider]) {
      if (!env[key]) ctx.addIssue({ code: "custom", path: [key], message: `Required for ${provider}` });
    }
  }
  if (env.KEEP_RECENT_TOKENS >= env.CONTEXT_THRESHOLD_TOKENS) {
    ctx.addIssue({ code: "custom", path: ["KEEP_RECENT_TOKENS"], message: "Must be below the compaction threshold" });
  }
});

export const readCoreEnv = () => core.parse(process.env);
export const readWorkerEnv = () => ({ ...readCoreEnv(), ...inference.parse({ ...process.env, ARK_API_KEY: process.env.ARK_API_KEY || process.env.API_KEY }) });
export const readGatewayEnv = () => ({ ...readWorkerEnv(), ...listener.parse(process.env) });
export type WorkerEnv = ReturnType<typeof readWorkerEnv>;
export type GatewayEnv = ReturnType<typeof readGatewayEnv>;
export type CoreEnv = ReturnType<typeof readCoreEnv>;
