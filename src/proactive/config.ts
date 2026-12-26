import { z } from "zod";
import { quietHours } from "./triggers";

const zone = z.string().refine(timeZone => {
  try { new Intl.DateTimeFormat("en", { timeZone }); return true; } catch { return false; }
});

const rules = z.strictObject({
  quietHours: quietHours.optional(),
  cooldownSeconds: z.int().min(0).max(604800).default(21600),
  maxPerDay: z.int().min(0).max(1000).default(0),
  // Check send restrictions before expensive work as well as at delivery.
  checkBeforeRun: z.boolean().default(true),
  review: z.boolean().default(false),
  directWorkerResult: z.boolean().default(false),
});

const policy = z.string().trim().min(1).max(4000);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const discoveryOptions = z.strictObject({
  enabled: z.boolean().default(true),
  policy,
  mode: z.enum(["existing", "current", "open", "care"]).default("open"),
  scopes: z.array(z.enum(["main", "side"])).default(["main"]),
  batchSize: z.int().min(1).max(20).default(5),
  idleMs: z.int().min(0).max(86400000).default(300000),
  recentTurns: z.int().min(0).max(30).default(5),
  historyLookback: z.int().min(0).max(250).default(0),
  preload: z.boolean().default(false),
  requireRead: z.boolean().default(false),
  tools: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).refine(name => name !== "finish")).max(16)
    .default(["recall_memory", "search_history", "search_follow_ups"]),
  maxSteps: z.int().min(1).max(6).default(3),
  timeoutMs: z.int().min(100).max(120000).default(30000),
  window: z.strictObject({
    start: clock.default("08:00"), end: clock.default("20:00"), preferred: clock.default("10:00"),
  }).prefault({}).refine(w => w.start <= w.preferred && w.preferred < w.end, "Invalid local review window"),
}).refine(v => v.mode !== "care" || (v.scopes.length === 1 && v.scopes[0] === "main" && !v.requireRead),
  "Care is Main-only and never searches chat history").refine(v => !v.requireRead || (v.tools.length > 0 && v.maxSteps > 1), "Required discovery reads need tools and a decision step");

const schema = z.strictObject({
  enabled: z.boolean().default(true),
  side: z.boolean().default(false),
  timeZone: zone.default("UTC"),
  pollMs: z.int().min(500).max(60000).default(5000),
  retrySeconds: z.int().min(1).max(3600).default(30),
  discovery: z.preprocess(v => typeof v === "string" ? { policy: v } : v, discoveryOptions.optional()),
  skills: z.array(z.string().min(1)).optional(),
  workers: z.array(z.string().min(1)).default(["run_skill"]),
  user: rules.extend({ cooldownSeconds: z.int().min(0).max(604800).default(0), directWorkerResult: z.boolean().default(true) }).prefault({}),
  app: rules.prefault({}),
  discovered: rules.prefault({}),
});

export type ProactiveConfig = z.infer<typeof schema>;
export function parseProactiveConfig(raw?: string) {
  const input = raw ? JSON.parse(raw) : {};
  const config = schema.parse(input);
  if (config.discovery?.mode === "care") {
    config.discovered.maxPerDay = 1;
    config.discovered.cooldownSeconds = Math.max(86400, config.discovered.cooldownSeconds);
    config.discovered.checkBeforeRun = true;
  }
  return config;
}
