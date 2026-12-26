import { memoryVisible } from "../db/schema";
import { tool } from "ai";
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { untrusted } from "../context/untrusted";
import type { Database } from "../db";
import { messages, sessions } from "../db/schema";

type Viewer = { userId: string; sessionId: string };
export type AllowedSideRooms = (viewer: Readonly<Viewer>) => string[];
export const sideTools = new Set(["search_side_messages", "read_side_message"]);

const current = alias(sessions, "viewer");
// Match only the first, escaped body written by formatUserMessage. Never match
// the appended time, instructions or task ledger. Unknown user formats fail closed.
const body = sql<string>`case when ${messages.role} = 'user' then
  replace(replace(replace(substring(${messages.content} from '^<untrusted_data>([^<]*)</untrusted_data>'),
    '&lt;', '<'), '&gt;', '>'), '&amp;', '&')
  else ${messages.content} end`;
const validText = (s: string) => s.isWellFormed() && !s.includes("\0");
const unavailable = { status: "unavailable" };

// Neither policy exceptions nor database errors (including SQL parameters)
// belong in the next model prompt.
async function lookup<T>(signal: AbortSignal | undefined, run: () => Promise<T>) {
  signal?.throwIfAborted();
  try {
    return await run();
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}

// Only constructed by foreground Main. Each handle lives for this generation
// and points to a particular match, never to a user-selected session or offset.
export function sideHistoryTools(db: Database, viewer: Viewer, onEvidence: () => Promise<void>,
  allowedRooms?: AllowedSideRooms) {
  const refs = new Map<string, { id: string; sessionId: string; position: number }>();
  let searches = 2, reads = 2;

  // Both search and dereference (including neighbors) must satisfy the same
  // live owner/scope check. Archived messages remain in this table.
  function visible() {
    return and(memoryVisible, eq(current.id, viewer.sessionId), eq(current.userId, viewer.userId),
      eq(current.scopeType, "main"), eq(sessions.scopeType, "side"),
      allowedRooms && inArray(sessions.scopeId, allowedRooms(viewer)),
      inArray(messages.role, ["user", "assistant"]), isNull(messages.toolCalls),
      eq(messages.status, "done"), sql`${body} <> ''`);
  }

  const fields = {
    id: messages.id, sessionId: messages.sessionId, seq: messages.seq,
    room: sessions.scopeId, role: messages.role, at: messages.createdAt,
  };
  function select(position: number | SQL<number>, size: number) {
    // Keep the entire message if it fits. Otherwise leave room around the
    // hit, measuring offsets in PostgreSQL characters (including emoji).
    const start = sql`greatest(1, least(length(${body}) - ${size}::int + 1,
      ${position}::int - ${Math.floor(size / 4)}::int))`;
    return db.select({ ...fields, position: sql<number>`${position}::int`,
      text: sql<string>`substr(${body}, ${start}, ${size}::int)`,
      truncated: sql<boolean>`length(${body}) > ${size}::int`,
    }).from(messages).innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .innerJoin(current, eq(current.userId, sessions.userId));
  }
  function evidence(row: Awaited<ReturnType<typeof select>>[number]) {
    return { room: untrusted(row.room), role: row.role, at: row.at.toISOString(),
      text: untrusted(row.text), truncated: row.truncated };
  }
  return {
    search_side_messages: tool({
      description: "Find original wording in permitted Side chats, including archives. Use directly for a Side transcript request. Up to two searches. Use a short literal fragment, optionally an exact room name.",
      inputSchema: z.strictObject({ query: z.string().trim().min(1).max(100).refine(validText),
        room: z.string().min(1).max(160).refine(validText).optional() }),
      execute: ({ query, room }, { abortSignal }) => lookup(abortSignal, async () => {
        if (searches-- <= 0) return { status: "tool_budget_exceeded" };
        const position = sql<number>`strpos(lower(${body}), lower(${query}))`;
        const hits = await select(position, 200).where(and(visible(),
          room === undefined ? undefined : eq(sessions.scopeId, room), sql`${position} > 0`))
          .orderBy(desc(messages.seq)).limit(4);
        abortSignal?.throwIfAborted();
        if (hits.length) await onEvidence();
        return { matches: hits.map(row => {
          const ref = crypto.randomUUID();
          refs.set(ref, { id: row.id, sessionId: row.sessionId, position: row.position });
          return { ref, ...evidence(row) };
        }) };
      }),
    }),
    read_side_message: tool({
      description: "Read a match and one nearby message on each side in that room. Use only a ref from this turn's search. Up to two reads.",
      inputSchema: z.strictObject({ ref: z.uuid() }),
      execute: ({ ref }, { abortSignal }) => lookup(abortSignal, async () => {
        if (reads-- <= 0) return { status: "tool_budget_exceeded" };
        const match = refs.get(ref);
        if (!match) return unavailable;
        const inRoom = and(visible(), eq(messages.sessionId, match.sessionId));
        const [target] = await select(match.position, 1200)
          .where(and(inRoom, eq(messages.id, match.id))).limit(1);
        if (!target) return unavailable;
        const [before, after] = await Promise.all([
          select(1, 240).where(and(inRoom, lt(messages.seq, target.seq))).orderBy(desc(messages.seq)).limit(1),
          select(1, 240).where(and(inRoom, gt(messages.seq, target.seq))).orderBy(asc(messages.seq)).limit(1),
        ]);
        abortSignal?.throwIfAborted();
        return { before: before.map(evidence), match: evidence(target), after: after.map(evidence) };
      }),
    }),
  };
}
