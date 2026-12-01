import { and, asc, eq, exists, gt, gte, inArray, lt, lte, or } from "drizzle-orm";
import type Redis from "ioredis";
import { generationKeys } from "../gateway/debouncer";
import { compact } from "../context/compactor";
import type { Summarize } from "../context/compactor";
import { messages, sessions } from "../db/schema";
import type { Session } from "../db/schema";
import type { MemoryProvider, MemorySession } from "../memory/interface";
import type { Database } from "../db";
import type { Inspector, TriggerEvent } from "../proactive/triggers";
import type { taskQueue } from "./queue";

type DreamingOptions = {
  db: Database;
  redis: Redis;
  prefix: string;
  threshold: number;
  keepRecentTokens: number;
  memory: MemoryProvider & { refreshProfile(session: MemorySession): Promise<void> };
  summarize(metadata: Record<string, string>): Summarize;
  now?: Date;
  activeHours?: number;
  idleHours?: number;
  userIds?: string[];
  onUserDreamed?(userId: string): Promise<void>;
};

export async function runDreamingCycle(options: DreamingOptions) {
  const { db, redis, prefix, memory } = options;
  const now = (options.now ?? new Date()).getTime();
  const since = new Date(now - (options.activeHours ?? 24) * 3_600_000);
  const idleBefore = new Date(now - (options.idleHours ?? 4) * 3_600_000);
  const threshold = Math.floor(options.threshold / 2);
  const activeMain = exists(db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.sessionId, sessions.id), eq(messages.role, "user"), gte(messages.createdAt, since), lte(messages.createdAt, new Date(now)),
  )));
  const idleMain = and(lt(sessions.updatedAt, idleBefore), gt(sessions.lastEstimatedTokens, threshold),
    exists(db.select({ id: messages.id }).from(messages).where(and(
      eq(messages.sessionId, sessions.id), eq(messages.isCompacted, false),
    ))));
  const candidates = await db.select({ session: sessions, active: activeMain.mapWith(Boolean) }).from(sessions).where(and(
    eq(sessions.scopeType, "main"), or(activeMain, idleMain),
    options.userIds && inArray(sessions.userId, options.userIds),
  ));
  const result = { profilesRefreshed: 0, compacted: 0, busy: 0, failed: 0 };

  for (const { session, active } of candidates) {
    const key = `${prefix}:dreaming:${session.id}`;
    const token = crypto.randomUUID();
    if (!await redis.set(key, token, "EX", 120, "NX")) { result.busy++; continue; }
    try {
      let complete = true;
      if (active) {
        try {
          await memory.refreshProfile(session);
          result.profilesRefreshed++;
        } catch {
          complete = false;
          result.failed++;
          console.warn("dreaming_profile_failed", { sessionId: session.id });
        }
      }
      if (session.updatedAt < idleBefore && session.lastEstimatedTokens > threshold) {
        const chatKeys = Object.values(generationKeys(prefix, session.id));
        const available = async (current: Session) => {
          if (current.updatedAt.getTime() !== session.updatedAt.getTime()) return false;
          return await redis.eval(`
            return redis.call('GET', KEYS[1]) == ARGV[1] and redis.call('EXISTS', unpack(KEYS, 2)) == 0 and 1 or 0
          `, 1 + chatKeys.length, key, ...chatKeys, token) === 1;
        };
        const [latest] = await db.select().from(sessions).where(eq(sessions.id, session.id));
        if (!latest || !await available(latest)) { result.busy++; continue; }
        const rows = await db.select().from(messages).where(and(eq(messages.sessionId, session.id),
          eq(messages.isCompacted, false))).orderBy(asc(messages.seq));
        let skipped = false;
        const updated = await compact(db, session, { estimatedTokens: session.lastEstimatedTokens, rows }, {
          threshold, keepRecentTokens: options.keepRecentTokens, memory,
          summarize: options.summarize({ sessionId: session.id, source: "dreaming" }),
          async canCommit(current) {
            skipped = !await available(current);
            return !skipped;
          },
        }, AbortSignal.timeout(50_000));
        if (skipped) { result.busy++; continue; }
        if (updated !== session) result.compacted++;
      }
      if (complete) await options.onUserDreamed?.(session.userId);
    } catch {
      result.failed++;
      console.warn("dreaming_user_failed", { sessionId: session.id });
    } finally {
      await redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end", 1, key, token);
    }
  }
  return result;
}

export function startWorkerCron(db: Database, tasks: ReturnType<typeof taskQueue>, dreaming: DreamingOptions,
  triggers?: { inspectors: readonly Inspector[]; emitTriggerEvent(event: TriggerEvent): Promise<unknown> }) {
  const reconcile = async () => {
    try {
      await tasks.reconcile(db);
    } catch {
      console.error("task_reconcile_failed");
    }
  };
  void reconcile();
  const queueCheck = Bun.cron("* * * * *", async () => {
    await reconcile();
    for (const inspect of triggers?.inspectors ?? []) {
      try { await inspect(triggers!.emitTriggerEvent); } catch { console.warn("trigger_inspector_failed"); }
    }
  });
  const maintenance = Bun.cron("0 3 * * *", async () => {
    try {
      console.info("dreaming_finished", await runDreamingCycle(dreaming));
    } catch {
      console.error("nightly_maintenance_failed");
    }
  });
  return () => {
    queueCheck.stop();
    maintenance.stop();
  };
}
