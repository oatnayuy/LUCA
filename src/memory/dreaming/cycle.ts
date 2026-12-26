import { and, desc, eq, inArray } from "drizzle-orm";
import type Redis from "ioredis";
import type { LanguageModel } from "ai";
import type { Database } from "../../db";
import { dreamRuns, dreamSources, sessions } from "../../db/schema";
import { generationKeys } from "../../gateway/debouncer";
import { legacyMemoryKey, memoryWriteLock } from "../scope";
import type { MemoryAdapter } from "../store";
import { relatedFacts } from "./relatedFacts";
import { selectBatch } from "./batch";
import { compile, propose } from "./plan";
import { checkRebuilt, selectRepairs } from "./pageCoverage";
import { pendingSources } from "./sources";
import type { DreamConfig, Mode } from "./config";
import { inverse } from "./types";
import type { Change, Maintenance, Review } from "./types";

export type DreamOptions = {
  db: Database; redis: Redis; prefix: string; sessionId: string; adapter: MemoryAdapter;
  config: DreamConfig; mode: Mode; model: LanguageModel; now?: Date;
  decide?: typeof propose;
};
type Progress = { remaining: string[]; seen: string[]; sources: string[]; refresh: string[]; more: boolean; checked?: string[] };
class Busy extends Error {}

async function withLease(o: DreamOptions, work: (args: {
  partition: string; revision: string; store: Maintenance; guard(): Promise<void>;
}) => Promise<string>) {
  const { db, redis, prefix, sessionId, config, mode } = o;
  const policy = config[mode];
  const [s] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!s || !config.enabled || !policy.enabled || !config.scopes.includes(s.scopeType)) return "disabled";
  if ((o.now ?? new Date()).getTime() - s.updatedAt.getTime() < policy.idleMinutes * 60_000) return "active";
  const partition = legacyMemoryKey(prefix, s);
  const store = o.adapter(partition).maintenance;
  if (!store) throw new Error("Missing memory maintenance adapter");
  const root = prefix + ":topics:" + partition;
  const token = crypto.randomUUID();
  const lock = memoryWriteLock(prefix, partition);
  const busy = [root, root + ":plan", root + ":sessions", prefix + ":dreaming:" + sessionId, ...Object.values(generationKeys(prefix, sessionId))];
  const ttl = Math.max(180_000, config.settleMs + 60_000, config.timeoutMs + 60_000);
  if (!await redis.set(lock, token, "PX", ttl, "NX")) return "busy";
  try {
    const revision = s.updatedAt.getTime() + "/" + (await redis.get(root + ":revision") ?? "0");
    const guard = async () => {
      const [live] = await db.select({ time: sessions.updatedAt }).from(sessions).where(eq(sessions.id, s.id));
      if (live?.time.getTime() !== s.updatedAt.getTime() || !await redis.eval(`
        if redis.call('get', KEYS[1]) ~= ARGV[1] or redis.call('exists', unpack(KEYS, 2)) > 0 then return 0 end
        return redis.call('pexpire', KEYS[1], ARGV[2])`, busy.length + 1, lock, ...busy, token, ttl)) throw new Busy();
    };
    await guard();
    return await work({ partition, revision, store, guard });
  } catch (err) {
    if (err instanceof Busy) return "busy";
    throw err;
  } finally {
    await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end", 1, lock, token);
  }
}

export async function runMemoryDream(o: DreamOptions) {
  const { db, sessionId, mode, config } = o;
  const policy = config[mode];
  const now = o.now ?? new Date();
  const deep = mode === "deep";
  const audit = config.pageMode === "current" && config.verifyCurrentPages && policy.repairPages && !policy.refreshAll;
  const unverified = new Set<string>();
  const stats = { batches: 0, edits: 0, rejected: 0, pages: 0, reused: 0, sources: 0,
    retries: 0, unresolvedPages: 0, runs: [] as string[] };
  const status = await withLease(o, async ({ partition, revision, store, guard }) => {
    const [last] = await db.select().from(dreamRuns).where(and(eq(dreamRuns.partition, partition),
      eq(dreamRuns.mode, mode), eq(dreamRuns.status, "done"))).orderBy(desc(dreamRuns.createdAt)).limit(1);
    let progress = last?.checkpoint as Progress | undefined;
    const checked = new Set<string>(progress?.more ? progress.checked : []);
    if (last && !progress?.more && now.getTime() - last.updatedAt.getTime() < policy.cooldownHours * 3_600_000) return "cooldown";
    for (let i = 0; i < policy.maxBatches; i++) {
      const batch = await pendingSources(db, partition, sessionId, policy, deep);
      if (!deep && !batch.ids.length && !progress?.remaining.length) return stats.batches ? "done" : "unchanged";
      await guard();
      await store.settle();
      const snapshot = await store.inspect();
      const backlog = progress?.remaining.length ? progress.remaining : deep && !i && !progress?.more
        ? snapshot.topics.map(t => t.id) : [];
      const todo = [...new Set([...batch.topics, ...backlog])];
      const visited = progress?.seen ?? [];
      const links = await relatedFacts(snapshot, policy, todo, batch.ids, visited, deep, store.searchFacts);
      const { topics, facts, remaining, seen, reviewed, sources, incompleteSources } =
        selectBatch(snapshot, policy, todo, visited, batch, deep, links);
      const visible = new Set(facts.map(f => f.id));
      const included = new Set(facts.map(f => f.topic));
      const factLinks = links.filter(link => visible.has(link.fact) && included.has(link.to));
      const review: Review = { excluded: snapshot.excluded, incompleteSources, sources, now, facts, factLinks,
        topics: await Promise.all(topics.map(async t => ({ ...t, body: policy.repairPages ? await store.body(t.id) : undefined }))) };
      const proposals = topics.length || sources.length
        ? await (o.decide ?? propose)(o.model, review, policy, config.timeoutMs) : [];
      const plan = compile(review, policy, proposals);
      const changed = new Map(plan.changes.flatMap(c => c.kind === "move" ? [[c.document, c.to] as const] : []));
      const added = plan.changes.flatMap(c => c.kind === "add" ? [c.topic] : []);
      const live = new Set([...snapshot.facts.map(f => changed.get(f.document) ?? f.topic), ...added]);
      if (audit) {
        const required = new Set(plan.changes.flatMap(c => {
          if (c.kind === "move") return [c.from, c.to];
          if (c.kind === "page") return [c.to.id];
          return c.kind === "add" ? [c.topic] : [];
        }));
        plan.refresh = await selectRepairs(o.model, config.timeoutMs, review, snapshot, plan.refresh, required, checked, unverified);
      }
      // Backstop missed online refreshes only within this review's scope.
      if (policy.repairPages) for (const id of snapshot.staleTopics ?? []) {
        if (included.has(id) && live.has(id) && !unverified.has(id) && !plan.refresh.includes(id)) plan.refresh.push(id);
      }
      // Never retire a page on the evidence of a partial batch alone.
      for (const id of plan.refresh) {
        if (!live.has(id) && snapshot.facts.some(f => f.topic === id && changed.has(f.document))) {
          plan.changes.push({ kind: "archive", topic: id, archived: true });
        }
      }
      const refresh = plan.refresh.filter(id => live.has(id));
      const more = !!remaining.length || batch.more || reviewed.length < batch.ids.length;
      if (audit) for (const id of refresh) checked.add(id);
      progress = { remaining, seen, sources: reviewed, refresh, more, ...(audit && more && { checked: [...checked] }) };
      await guard();
      const [run] = await db.insert(dreamRuns).values({ sessionId, partition, mode, status: "applying", revision,
        checkpoint: progress }).returning({ id: dreamRuns.id });
      const undo: Change[] = [];
      try {
        for (const edit of plan.changes) {
          await guard();
          undo.unshift(inverse(edit));
          await db.update(dreamRuns).set({ undo }).where(eq(dreamRuns.id, run.id));
          await store.apply(edit);
        }
        await guard();
        // A delta cannot reliably remove stale statements when evidence is reclassified.
        const full = { ...policy, refresh: "full" as const };
        const reused = await store.refresh(refresh, changed.size || audit ? full : policy, guard);
        stats.reused += reused ?? 0;
        if (audit && refresh.length) {
          let pending = refresh;
          for (let attempt = 0; ; attempt++) {
            await guard();
            pending = await checkRebuilt(o.model, config.timeoutMs, store, pending, policy.factBatch, unverified);
            if (!pending.length || attempt >= config.pageRepairRetries) break;
            await guard();
            await store.refresh(pending, full, guard);
            stats.retries += pending.length;
            stats.pages += pending.length;
          }
          stats.unresolvedPages += pending.length;
        }
        await guard();
        await db.transaction(async tx => {
          if (reviewed.length) await tx.update(dreamSources).set({ reviewed: true, ...(deep && { audited: true }) })
            .where(and(eq(dreamSources.partition, partition), inArray(dreamSources.messageId, reviewed)));
          await tx.update(dreamRuns).set({ status: "done", updatedAt: new Date() }).where(eq(dreamRuns.id, run.id));
        });
      } catch (err) {
        await db.update(dreamRuns).set({ status: "partial" }).where(eq(dreamRuns.id, run.id));
        throw err;
      }
      stats.runs.push(run.id);
      stats.batches++;
      stats.edits += plan.changes.length;
      stats.rejected += plan.rejected;
      stats.pages += refresh.length;
      stats.sources += sources.length;
      if (!more) return "done";
    }
    return "partial";
  });
  return { status, ...stats, unverifiedPages: unverified.size };
}

export async function undoMemoryDream(o: DreamOptions, runId: string) {
  return withLease(o, async ({ partition, revision, store, guard }) => {
    const [last] = await o.db.select().from(dreamRuns).where(and(eq(dreamRuns.partition, partition),
      inArray(dreamRuns.status, ["done", "partial", "applying"]))).orderBy(desc(dreamRuns.createdAt)).limit(1);
    if (!last || last.id !== runId || last.revision !== revision || last.mode !== o.mode) return "stale";
    const progress = last.checkpoint as Progress;
    for (const edit of last.undo as Change[]) {
      await guard();
      await store.apply(edit);
    }
    const active = new Set((await store.inspect()).topics.map(t => t.id));
    const refresh = [...progress.refresh, ...(last.undo as Change[]).flatMap(c => c.kind === "archive" ? [c.topic] : [])];
    await store.refresh(refresh.filter(id => active.has(id)),
      { ...o.config[o.mode], refresh: "full" }, guard);
    await guard();
    await o.db.transaction(async tx => {
      if (progress.sources.length) await tx.update(dreamSources)
        .set(o.mode === "deep" ? { audited: false } : { reviewed: false })
        .where(and(eq(dreamSources.partition, partition), inArray(dreamSources.messageId, progress.sources)));
      await tx.update(dreamRuns).set({ status: "undone" }).where(eq(dreamRuns.id, runId));
    });
    return "undone";
  });
}
