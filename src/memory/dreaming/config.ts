import { z } from "zod";

const count = (n: number, max: number) => z.int().min(1).max(max).default(n);
const policy = (deep: boolean) => z.strictObject({
  enabled: z.boolean().default(true),
  cron: z.string().min(1).default(deep ? "30 4 * * 0" : "0 2 * * *"),
  idleMinutes: z.number().nonnegative().default(30),
  cooldownHours: z.number().nonnegative().default(deep ? 144 : 12),
  sources: z.enum(["off", "selective", "full"]).default(deep ? "full" : "selective"),
  topicBatch: count(12, 64), sourceBatch: count(64, 128), maxSourceChars: count(12_000, 128_000),
  neighborThreshold: z.number().min(0).max(1).default(0.3),
  factNeighbors: z.int().min(0).max(3).default(1),
  factQueryLimit: z.int().min(0).max(16).default(4),
  factSimilarity: z.number().min(0).max(1).default(0.6),
  factTimeoutMs: count(2000, 5000),
  factCheckLimit: z.int().min(0).max(16).default(4),
  factBatch: count(96, 512),
  maxBatches: count(deep ? 16 : 2, 256), maxEdits: count(24, 128),
  budget: z.enum(["low", "mid", "high"]).default(deep ? "mid" : "low"),
  refresh: z.enum(["delta", "full"]).default(deep ? "full" : "delta"),
  reuseVerifiedPages: z.boolean().default(true),
  refreshAll: z.boolean().default(false),
  inference: z.enum(["off", "conservative", "adaptive"]).default("off"),
  preserveCompoundFacts: z.boolean().default(true),
  verifyRetirements: z.boolean().default(true),
  deduplicate: z.boolean().default(true), supersede: z.boolean().default(true),
  expire: z.boolean().default(true), decayDays: z.number().nonnegative().default(90),
  merge: z.boolean().default(true), split: z.boolean().default(true), rename: z.boolean().default(true),
  omissions: z.boolean().default(true), repairPages: z.boolean().default(true),
}).prefault({});

export const dreamConfig = z.strictObject({
  enabled: z.boolean().default(false),
  scopes: z.array(z.enum(["main", "side"])).default(["main"]),
  model: z.enum(["primary", "gate", "summary", "fallback"]).default("gate"),
  timeoutMs: count(60_000, 240_000), settleMs: count(120_000, 600_000),
  pageMode: z.enum(["evidence", "current"]).default("evidence"),
  verifyCurrentPages: z.boolean().default(true),
  pageRepairRetries: z.int().min(0).max(2).default(1),
  compactPageChars: z.int().min(0).max(420).default(400),
  pageTokens: count(360, 4096),
  pageRefreshSeconds: z.int().min(0).max(3600).default(30),
  concurrency: count(1, 16), attempts: count(2, 5),
  daily: policy(false), deep: policy(true),
});
export type DreamConfig = z.infer<typeof dreamConfig>;
export type Mode = "daily" | "deep";
export type Policy = DreamConfig[Mode];
export function parseDreamConfig(raw?: string) {
  return dreamConfig.parse(raw ? JSON.parse(raw) : {});
}
