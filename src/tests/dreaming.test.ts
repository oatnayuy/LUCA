import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { atomicUnits } from "../context/assembler";
import { messages, sessions } from "../db/schema";
import type { NewMessage } from "../db/schema";
import { runDreamingCycle } from "../workers/cron";
import { gatewayFixture } from "./gatewayFixture";
import { MockLanguageModelV4, reply } from "./model";

test("Dreaming refreshes active main profiles and only commits still-idle, half-full, unlocked histories", async () => {
  const f = await gatewayFixture(new MockLanguageModelV4({ doStream: reply("unused") }));
  const now = new Date();
  const old = new Date(now.getTime() - 5 * 3_600_000);
  const recentUser = crypto.randomUUID();
  const common = { frozenMemorySnapshot: "before", lastEstimatedTokens: 601 };
  const [idle, recent, side] = await f.db.insert(sessions).values([
    { ...common, userId: f.userId, scopeType: "main", scopeId: "default", updatedAt: old },
    { ...common, userId: recentUser, scopeType: "main", scopeId: "default", updatedAt: now },
    { ...common, userId: f.userId, scopeType: "side", scopeId: "side", updatedAt: old },
  ]).returning();
  const refreshed: string[] = [], hooks: string[] = [];
  let calls = 0, enqueueDuringSummary = false;
  const pending = `${f.env.REDIS_PREFIX}:pending:${idle.id}`;
  const lease = `${f.env.REDIS_PREFIX}:lease:${idle.id}`;
  const options = {
    db: f.db, redis: f.redis, prefix: f.env.REDIS_PREFIX, userIds: [idle.userId, recent.userId], now,
    threshold: 1001, keepRecentTokens: 1,
    memory: { async recall() { return ""; }, async getSnapshot() { return "refreshed"; }, ingestTurnAsync() {}, async flush() {},
      async refreshProfile(s: { id: string }) { refreshed.push(s.id); } },
    summarize: () => async () => {
      calls++;
      if (enqueueDuringSummary) await f.redis.set(pending, "new generation");
      return "dreamed";
    },
    async onUserDreamed(id: string) { hooks.push(id); },
  };
  try {
    for (const s of [idle, recent, side]) {
      const common = { sessionId: s.id, createdAt: s.updatedAt, status: "done" as const };
      const rows: NewMessage[] = [
        { ...common, role: "user", content: "run ping" },
        { ...common, role: "assistant", toolCalls: [{ toolCallId: "ping", toolName: "quick_ping", input: {} }] },
        { ...common, role: "tool", toolCallId: "ping", toolName: "quick_ping", content: '{"type":"json","value":"pong"}' },
        { ...common, role: "assistant", content: "final" },
      ];
      await f.db.insert(messages).values(rows);
    }
    for (const busy of [lease, pending]) {
      await f.redis.set(busy, "busy");
      expect((await runDreamingCycle(options)).busy).toBe(1);
      await f.redis.del(busy);
    }
    expect(calls).toBe(0);
    enqueueDuringSummary = true;
    expect((await runDreamingCycle(options)).busy).toBe(1);
    expect((await f.rows(idle.id)).every(r => !r.isCompacted)).toBe(true);
    expect(hooks).not.toContain(idle.userId);
    await f.redis.del(pending);
    enqueueDuringSummary = false;
    hooks.length = refreshed.length = 0;
    expect(await runDreamingCycle(options)).toEqual({ profilesRefreshed: 2, compacted: 1, failed: 0, busy: 0 });
    expect(calls).toBe(2);
    expect(refreshed.sort()).toEqual([idle.id, recent.id].sort());
    expect(hooks.sort()).toEqual([idle.userId, recent.userId].sort());
    const [after] = await f.db.select().from(sessions).where(eq(sessions.id, idle.id));
    expect(after).toMatchObject({ compactionSummary: "dreamed", frozenMemorySnapshot: "refreshed" });
    const rows = await f.rows(idle.id);
    expect(atomicUnits(rows.filter(r => r.isCompacted)).map(unit => unit.map(r => r.role))).toEqual([["user"], ["assistant", "tool"]]);
    expect(atomicUnits(rows.filter(r => !r.isCompacted)).flat().map(r => r.content)).toEqual(["final"]);
    for (const s of [recent, side]) {
      expect((await f.db.select().from(sessions).where(eq(sessions.id, s.id)))[0]).toEqual(s);
      expect((await f.rows(s.id)).some(r => r.isCompacted)).toBe(false);
    }
  } finally {
    await f.db.delete(messages).where(eq(messages.sessionId, recent.id));
    await f.db.delete(sessions).where(eq(sessions.id, recent.id));
    await f.close();
  }
});
