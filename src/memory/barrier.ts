import { digest } from "./hindsight/erasure";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Database, DbTransaction } from "../db";
import { erasures, memoryMasks, memoryVisible, messages, sessions } from "../db/schema";
import type { Turn } from "./topics";

type Store = Database | DbTransaction;
export const applied = (bank: string) => and(eq(erasures.bank, bank), ne(erasures.state, "preview"));

export async function barrier(db: Store, bank: string) {
  const [latest] = await db.select({ through: erasures.through }).from(erasures).where(applied(bank))
    .orderBy(desc(erasures.through)).limit(1);
  return latest?.through;
}

// The cutoff is the input position, never enqueue/retry time. Only use this
// after flushing old queues under the bank's normal serialization protocol.
export async function staleInputs(db: Store, bank: string, turns: Pick<Turn, "id">[]) {
  const through = await barrier(db, bank);
  if (through === undefined || !turns.length) return new Set<string>();
  const ids = turns.map(t => t.id);
  const live = await db.select({ id: messages.id }).from(messages)
    .where(and(inArray(messages.id, ids), sql`${messages.seq} > ${through}`, memoryVisible));
  return new Set(ids.filter(id => !live.some(row => row.id === id)));
}

class DocumentFence extends Set<string> {
  readonly successors = new Map<string, { unit: string; hash: string }>();
}

// Same-ID replacements must not let an old in-flight value through.
export function blocked(fence: Set<string>, doc: string, unit: string | undefined, text: string) {
  if (!fence.has(doc)) return false;
  const current = fence instanceof DocumentFence && fence.successors.get(doc);
  return !current || current.unit !== unit || current.hash !== digest(text);
}

export async function deniedDocuments(db: Store, bank: string) {
  const jobs = await db.select({ targets: erasures.targets, state: erasures.state }).from(erasures)
    .where(applied(bank)).orderBy(desc(erasures.through), desc(erasures.createdAt));
  const fence = new DocumentFence();
  for (const job of jobs) for (const { document, edit } of job.targets) {
    if (fence.has(document)) continue;
    fence.add(document);
    if (edit?.unit && (job.state === "verified" || job.state === "partial"))
      fence.successors.set(document, { unit: edit.unit, hash: edit.hash });
  }
  return fence;
}

// Native page generation can read any world fact in this bank. A job may
// exclude itself only after its own documents have passed readback.
export async function pageWritesHeld(db: Store, bank: string, completed?: string) {
  const [held] = await db.select({ id: erasures.id }).from(erasures)
    .where(and(eq(erasures.bank, bank), inArray(erasures.state, ["pending", "isolated"]),
      completed ? ne(erasures.id, completed) : undefined)).limit(1);
  return !!held;
}

export async function hiddenPages(db: Store, bank: string) {
  const jobs = await db.select({ pages: erasures.pages }).from(erasures).where(applied(bank));
  return new Set(jobs.flatMap(j => j.pages));
}

export async function maskReply(tx: DbTransaction, session: string, id: string) {
  await tx.execute(sql`insert into memory_masks(message_id)
    select id from messages where session_id = ${session} and seq >= (select seq from messages where id = ${id})
    on conflict do nothing`);
}

export async function quarantine(tx: DbTransaction, user: string, ids: string[]) {
  const rooms = await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, user))
    .orderBy(sessions.id).for("update");
  const roomIds = rooms.map(r => r.id);
  const [last] = await tx.select({ seq: messages.seq }).from(messages)
    .where(inArray(messages.sessionId, roomIds)).orderBy(desc(messages.seq)).limit(1);
  await tx.insert(memoryMasks).values(ids.map(messageId => ({ messageId }))).onConflictDoNothing();
  // Historic tool results and free-form answers may repeat a fact without
  // attribution. Do not remove transcript rows or invalidate unrelated facts.
  await tx.execute(sql`insert into memory_masks(message_id)
    select id from messages where session_id in (select id from sessions where user_id = ${user})
    and role <> 'user' and not exists (
      select 1 from proactive_deliveries d join follow_ups f on f.id = d.follow_up_id
      where d.message_id = messages.id and f.source = 'user')
    and seq >= (select min(seq) from messages where id in ${ids})
    on conflict do nothing`);
  await tx.update(sessions).set({ frozenMemorySnapshot: null, compactionSummary: null })
    .where(eq(sessions.userId, user));
  await tx.execute(sql`update discovery_turns set care_allowed = false, processed_at = now()
    where message_id in ${ids}`);
  await tx.execute(sql`update follow_ups set state = 'closed', revision = revision + 1,
    objective = '', evidence = null, matter = null
    where source = 'discovered' and session_id in (select id from sessions where user_id = ${user})
    and (matter->>'intentId' in ${ids} or matter->>'priorId' in ${ids} or matter->>'triggerId' in ${ids}
      or matter->'care'->>'moveId' in ${ids})`);
  return last.seq;
}
