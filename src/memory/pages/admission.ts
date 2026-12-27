import { and, eq, inArray } from "drizzle-orm";
import type Redis from "ioredis";
import { z } from "zod";
import type { Database } from "../../db";
import { messages, memoryVisible, sessions } from "../../db/schema";
import { publicMemory } from "../evidence";
import { memoryKey } from "../scope";
import type { Decision, Turn } from "../topics";
import type { sources } from "./evidence";
import { digest } from "../evidence";

export type Fact = Awaited<ReturnType<typeof sources>>[number];
export type Store = Pick<Redis, "get" | "eval">;
export type Account = { db: Database; prefix: string; bank: string };
export const day = 86_400_000;
const identity = (doc: string, room: string, message: string, text: string, facet?:string) => digest([doc,room,message,text,...(facet?[facet]:[])]);

// Only the committed plan grants admission. An old world row, a deferred
// turn, a quoted private conversation or a partial retention grant cannot.
export function admissions(turns: Turn[], decision: Decision) {
  const allowed = new Map(turns.filter(t => !t.noPage && !t.truncated &&
    !decision.restricted?.includes(t.id) && !decision.deferred.includes(t.id)).map(t => [t.id, t]));
  const counts = new Map<string, number>();
  return (decision.facts ?? []).flatMap(({ source, text, facet }) => {
    const index = counts.get(source.id) ?? 0;
    counts.set(source.id, index + 1);
    if (allowed.get(source.id)?.sessionId !== source.sessionId) return [];
    return [identity(`turn-${source.id}-fact-${index}`, source.sessionId, source.id, publicMemory(text),facet)];
  });
}

// Read only IDs and ownership. Never fetch a message body or apply the
// request cutoff to an unrelated older fact.
export async function admitted(account: Account, redis: Store, facts: Fact[]) {
  const { prefix, bank } = account;
  const root = prefix + ":topics:" + bank;
  const hashes = await redis.eval("return redis.call('zrangebyscore',KEYS[1],ARGV[1],'+inf')",
    1, root + ":admitted", Date.now() - 30 * day) as string[];
  const eligible = facts.filter(f => {
    const { session_id: room, message_id: message } = f.metadata;
    return !f.tags?.length && z.uuid().safeParse(message).success && z.uuid().safeParse(room).success &&
      f.text.length <= 1200 && hashes.includes(identity(f.document_id, room, message, f.text,f.metadata.facet));
  });
  return owned(account, eligible);
}

export async function owned(account: Account, eligible: Fact[]) {
  const { db, prefix, bank } = account;
  if (!eligible.length) return [];
  if (eligible.length > 500) {
    const verified: Fact[] = [];
    for (let i = 0; i < eligible.length; i += 500) verified.push(...await owned(account, eligible.slice(i, i + 500)));
    return verified;
  }
  eligible = eligible.filter(f => z.uuid().safeParse(f.metadata.message_id).success &&
    f.document_id.startsWith("turn-" + f.metadata.message_id + "-fact-") &&
    /-fact-\d+$/.test(f.document_id) && !f.tags?.length);
  const rows = await db.select({ id: messages.id, session: messages.sessionId, user: sessions.userId })
    .from(messages).innerJoin(sessions, eq(messages.sessionId, sessions.id))
    .where(and(inArray(messages.id, eligible.map(f => f.metadata.message_id)), eq(messages.status, "done"),
      eq(messages.role, "user"), memoryVisible));
  return eligible.filter(f => rows.some(r => r.id === f.metadata.message_id && r.session === f.metadata.session_id &&
    memoryKey(prefix, { id: r.session, userId: r.user, scopeType: "main" }) === bank));
}
