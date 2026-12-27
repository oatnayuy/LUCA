import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../../db";
import { dreamSources, messages } from "../../db/schema";
import { originalUserText } from "../../context/untrusted";
import type { Decision, Turn } from "../topics";
import type { Policy } from "./config";

// Compute positions before filtering to the batch. Global sequence numbers and
// turns from another session must never appear in the memory service.
export function sourceOrder(db: Database) {
  return async (sources: { id: string; sessionId: string }[]) => {
    const ordered = db.select({ id: messages.id, sessionId: messages.sessionId, createdAt: messages.createdAt,
      ordinal: sql<number>`row_number() over (partition by ${messages.sessionId} order by ${messages.seq})`.mapWith(Number).as("ordinal"),
    }).from(messages).where(and(eq(messages.role, "user"),
      inArray(messages.sessionId, [...new Set(sources.map(s => s.sessionId))]))).as("ordered_sources");
    const rows = await db.select().from(ordered).where(inArray(ordered.id, sources.map(s => s.id)));
    return new Map(rows.map(r => [r.id, { sessionId: r.sessionId, ordinal: r.ordinal, timestamp: r.createdAt.toISOString() }]));
  };
}

export function recordSources(db: Database, scopes: readonly string[] = ["main", "side"]) {
  return async (partition: string, turns: Turn[], decision: Pick<Decision, "groups" | "facts">) => {
    // Untagged decisions are complete. The legacy omission detector would treat
    // their empty topic lists as missing assignments and invent pages for them.
    if (decision.facts !== undefined) return;
    const sources = [...turns, ...decision.groups.flatMap(g => g.facts.map(f => f.source))];
    const ids = [...new Set(sources.filter(t => scopes.includes(t.scopeType ?? "main")).map(t => t.id))];
    if (!ids.length) return;
    const existing = await db.select({ id: messages.id }).from(messages)
      .where(and(inArray(messages.id, ids), eq(messages.role, "user")));
    if (!existing.length) return;
    await db.insert(dreamSources).values(existing.map(({ id }) => ({
      partition, messageId: id,
      topics: decision.groups.filter(g => g.facts.some(f => f.source.id === id)).map(g => g.id),
    }))).onConflictDoUpdate({
      target: dreamSources.messageId,
      set: { topics: sql`excluded.topics`, reviewed: false, audited: false },
      setWhere: sql`excluded.partition = dream_sources.partition and excluded.topics <> dream_sources.topics`,
    });
  };
}

export async function pendingSources(db: Database, partition: string, sessionId: string, policy: Policy, deep: boolean) {
  const rows = await db.select({ id: messages.id, created: messages.createdAt, topics: dreamSources.topics,
    ...(policy.sources !== "off" && { content: messages.content }) })
    .from(dreamSources).innerJoin(messages, eq(dreamSources.messageId, messages.id))
    .where(and(eq(dreamSources.partition, partition), eq(deep ? dreamSources.audited : dreamSources.reviewed, false),
      eq(messages.sessionId, sessionId), eq(messages.role, "user"), eq(messages.status, "done")))
    .orderBy(asc(messages.seq)).limit(policy.sourceBatch + 1);
  return packSources(rows, policy, sessionId);
}

export function packSources(rows: { id: string; created: Date; topics: string[]; content?: string | null }[],
  policy: Policy, sessionId: string) {
  // Never classify a source as an omission just because the owning page fell outside
  // this batch. Pack later rows of the selected subjects before opening new subjects.
  const subjects = new Set<string>();
  let chars = 0;
  const selected = rows.filter(row => {
    const next = new Set([...subjects, ...row.topics]);
    const size = row.content && (policy.sources === "full" || row.topics.length) ? row.content.length : 0;
    if ((subjects.size && next.size > policy.topicBatch) || (chars && chars + size > policy.maxSourceChars)) return false;
    chars += size;
    for (const id of row.topics) subjects.add(id);
    return true;
  }).slice(0, policy.sourceBatch);
  return {
    more: selected.length < rows.length,
    ids: selected.map(r => r.id), topics: [...new Set(selected.flatMap(r => r.topics))],
    owners: new Map(selected.map(r => [r.id, r.topics])),
    sources: selected.flatMap(row => {
      if (!row.content || (policy.sources === "selective" && !row.topics.length)) return [];
      return [{ id: row.id, sessionId, timestamp: row.created.toISOString(), unassigned: !row.topics.length,
        text: originalUserText(row.content).slice(0, Math.min(8000, policy.maxSourceChars)) }];
    }),
  };
}
