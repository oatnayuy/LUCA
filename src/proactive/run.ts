import { and, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import type Redis from "ioredis";
import type { Database, DbTransaction } from "../db";
import { asyncTasks, followUps, messages, proactiveDeliveries, sessions } from "../db/schema";
import type { Session } from "../db/schema";
import { generationKeys } from "../gateway/debouncer";
import type { Guardrails } from "../gateway/guardrails";
import { guardrails } from "../gateway/guardrails";
import { estimateTokens } from "../llm/tokens";
import { careState } from "./careDecision";
import { isCare, retireCare } from "./care";
import { decide, review } from "./decide";
import type { Action, Inference } from "./decide";
import { advance, enabled } from "./schedule";
import type { FollowUp } from "./schedule";
import { nextWindow } from "./discoveryTime";
import { isQuiet } from "./triggers";

export type Runtime = Inference & {
  prefix: string; redis: Redis; now?(): Date; guardrails?: Guardrails;
  isOptedOut?(session: Session, source: FollowUp["source"]): Promise<boolean>;
  canRun?(session: Session, item: FollowUp): Promise<boolean>;
};

type Store = Database | DbTransaction;
async function latest(db: Store, sessionId: string) {
  const [row] = await db.select({ seq: messages.seq }).from(messages).where(eq(messages.sessionId, sessionId))
    .orderBy(desc(messages.seq)).limit(1);
  return row?.seq;
}

// Check both local quiet windows. A trigger may add restrictions, never weaken the policy.
async function blockedUntil(db: Store, options: Runtime, session: Session, item: FollowUp, now: Date) {
  const rules = options.config[item.source];
  if (item.source === "discovered" && options.config.discovery) {
    const until = nextWindow(now, options.config.timeZone, options.config.discovery.window);
    if (until) return until;
  }
  for (const window of [rules.quietHours, item.quietHours ?? undefined]) {
    if (!window || !isQuiet(window, now)) continue;
    // PostgreSQL converts the local end time with the offset applicable on that date.
    const local = sql`(${now.toISOString()}::timestamptz at time zone ${window.timeZone})`;
    const [end] = await db.select({
      ms: sql<number>`extract(epoch from ((${local}::date + ${window.end}::time +
        case when ${local}::time >= ${window.end}::time then interval '1 day' else interval '0' end)
        at time zone ${window.timeZone})) * 1000`,
    }).from(sessions).where(eq(sessions.id, session.id));
    return new Date(Math.max(now.getTime() + 1000, Number(end.ms)));
  }
  if (!rules.cooldownSeconds && !rules.maxPerDay) return;
  const zone = options.config.timeZone;
  const time = proactiveDeliveries.deliveredAt;
  const midnight = sql`date_trunc('day', ${now.toISOString()}::timestamptz at time zone ${zone})`;
  const [usage] = await db.select({
    last: sql<number>`extract(epoch from max(${time})) * 1000`,
    today: sql<number>`count(*) filter (where ${time} at time zone ${zone} >= ${midnight})`,
    tomorrow: sql<number>`extract(epoch from ((${midnight} + interval '1 day') at time zone ${zone})) * 1000`,
  }).from(proactiveDeliveries).innerJoin(followUps, eq(followUps.id, proactiveDeliveries.followUpId))
    .innerJoin(sessions, eq(sessions.id, followUps.sessionId))
    .where(and(eq(sessions.userId, session.userId), eq(followUps.namespace, options.prefix),
      item.source === "user" ? eq(followUps.source, "user") : inArray(followUps.source, ["app", "discovered"]),
      gt(time, new Date(now.getTime() - Math.max(172800, rules.cooldownSeconds) * 1000))));
  const until = Math.max(usage.last ? Number(usage.last) + rules.cooldownSeconds * 1000 : 0,
    rules.maxPerDay && usage.today >= rules.maxPerDay ? Number(usage.tomorrow) : 0);
  if (until > now.getTime()) return new Date(Math.ceil(until));
}

function nextRun(item: FollowUp, now: Date) {
  if (!item.intervalSeconds) return { state: "closed" as const };
  const step = item.intervalSeconds * 1000;
  const due = item.dueAt.getTime();
  const nextAt = new Date(due + (1 + Math.floor((now.getTime() - due) / step)) * step);
  return { state: "ready" as const, nextAt, dueAt: nextAt, taskId: null };
}

export async function runFollowUp(options: Runtime, id: string, revision: number) {
  const { db, prefix, config, redis, dispatch, now = () => new Date() } = options;
  const match = and(eq(followUps.namespace, prefix), eq(followUps.id, id),
    eq(followUps.revision, revision), eq(followUps.state, "ready"), lte(followUps.nextAt, now()));
  const [row] = await db.select({ item: followUps, session: sessions }).from(followUps)
    .innerJoin(sessions, eq(sessions.id, followUps.sessionId)).where(match);
  if (!row) return "stale";
  const { session, item } = row;
  const care = isCare(item);
  const closed = care ? retireCare : { state: "closed" as const };
  const rules = config[item.source];
  const lock = prefix + ":proactive:processing:" + session.userId;
  const owner = crypto.randomUUID();
  const busy = () => redis.exists(...Object.values(generationKeys(prefix, session.id)));
  const defer = async (store: Store, nextAt = new Date(now().getTime() + config.retrySeconds * 1000)) => {
    if (care && item.matter?.care && +nextAt >= Date.parse(item.matter.care.expires)) {
      await store.update(followUps).set({ ...advance(), ...closed }).where(match);
      return "complete" as const;
    }
    await store.update(followUps).set({ ...advance(), nextAt }).where(match);
    return "deferred" as const;
  };
  if (!await redis.set(lock, owner, "PX", 90000, "NX")) return "busy";
  try {
    // Another consumer may have committed this revision before we acquired the lock.
    const [stillDue] = await db.select({ id: followUps.id }).from(followUps).where(match);
    if (!stillDue) return "stale";
    const disabled = async () => !enabled(config, session) ||
      (item.source === "discovered" && (care !== (config.discovery?.mode === "care") ||
        (care && session.scopeType !== "main"))) ||
      (item.source === "discovered" && (!config.discovery?.enabled || !config.discovery.scopes.includes(session.scopeType))) ||
      await options.isOptedOut?.(session, item.source);
    const state = care ? await careState(db, item, now()) : undefined;
    if (await disabled() || state === "closed") {
      await db.update(followUps).set({ ...advance(), ...closed }).where(match);
      return "disabled";
    }
    if (state === "pending" || await busy() || (options.canRun && !await options.canRun(session, item))) return defer(db);
    if (rules.checkBeforeRun || item.taskId) {
      const until = await blockedUntil(db, options, session, item, now());
      if (until) return defer(db, until);
    }
    const seq = await latest(db, session.id);
    const [task] = item.taskId ? await db.select({ status: asyncTasks.status, resultSummary: asyncTasks.resultSummary })
      .from(asyncTasks).where(and(eq(asyncTasks.id, item.taskId), eq(asyncTasks.followUpId, id),
        eq(asyncTasks.sourceSessionId, session.id), eq(asyncTasks.userId, session.userId))) : [];
    if (item.taskId && !task) throw new Error("Missing proactive task");
    const memoryRevision = care ? await options.memory.getRevision?.(session) : undefined;
    const decisionAt = now();
    let action: Action = await decide(options, session, item, decisionAt, task);
    if (action.kind === "notify") {
      const until = await blockedUntil(db, options, session, item, now());
      if (until) return defer(db, until);
      if (!await (options.guardrails ?? guardrails).output(action.text, "", session.userId) ||
          (rules.review && !await review(options, item, action.text, decisionAt, task, action.timeline))) action = { kind: "complete" };
    }
    const result = await db.transaction(async tx => {
      // Chat writes take the same session lock. Never hold a row lock during inference.
      await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, session.id)).for("update");
      const [current] = await tx.select({ id: followUps.id }).from(followUps).where(match).for("update");
      if (!current) return "stale";
      if (await redis.get(lock) !== owner) throw new Error("Proactive lease expired");
      if (await busy() || seq !== await latest(tx, session.id)) return defer(tx);
      if (care && memoryRevision !== await options.memory.getRevision?.(session)) return defer(tx);
      if (await disabled() || (care && await careState(tx, item, now()) !== "ready")) {
        await tx.update(followUps).set({ ...advance(), ...closed }).where(match);
        return "disabled";
      }
      const at = now();
      if (action.kind === "dispatch") {
        const { taskType, payload, title } = action;
        const [created] = await tx.insert(asyncTasks).values({ userId: session.userId, sourceSessionId: session.id,
          followUpId: id, taskType, payload, title }).returning({ taskId: asyncTasks.id });
        await tx.update(followUps).set({ ...advance(), state: "waiting", taskId: created.taskId }).where(match);
        return created;
      }
      if (action.kind === "reschedule") return defer(tx, action.at);
      if (action.kind === "notify") {
        const until = await blockedUntil(tx, options, session, item, at);
        if (until) return defer(tx, until);
        const [msg] = await tx.insert(messages).values({ sessionId: session.id, role: "assistant",
          status: "done", content: action.text, createdAt: at }).returning({ id: messages.id });
        await tx.insert(proactiveDeliveries).values({ messageId: msg.id, followUpId: id, revision, taskId: item.taskId, deliveredAt: at });
        await tx.update(sessions).set({ updatedAt: at,
          lastEstimatedTokens: sql`${sessions.lastEstimatedTokens} + ${estimateTokens(action.text)}` }).where(eq(sessions.id, session.id));
      }
      await tx.update(followUps).set({ ...advance(), ...(care ? closed : nextRun(item, at)) }).where(match);
      return action.kind;
    });
    if (typeof result === "object") {
      await dispatch.enqueue(result.taskId).catch(() => console.warn("proactive_enqueue_deferred", { id }));
      return "dispatch";
    }
    if (result === "notify" && !care) await dispatch.notify(session.userId).catch(() => console.warn("proactive_signal_deferred", { id }));
    return result;
  } finally {
    await redis.eval("if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end", 1, lock, owner);
  }
}
