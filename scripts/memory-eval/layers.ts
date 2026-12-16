import { and, eq, inArray } from "drizzle-orm";
import type Redis from "ioredis";
import { assemble } from "../../src/context/assembler";
import { untrusted } from "../../src/context/untrusted";
import { connectDatabase } from "../../src/db";
import { messages, sessions } from "../../src/db/schema";
import type { Session } from "../../src/db/schema";
import { replyStyleKey } from "../../src/memory/scope";
import { ReplyStyleSchema } from "../../src/memory/replyStyle";
import { runIdleCompaction } from "../../src/workers/cron";
import type { Services } from "./answer";
import type { Trial } from "./service";

// A second synthetic user takes the actual runtime path, independently of the historical import.
export async function evaluateLayers(run: Trial, services: Services, redis: Redis) {
  const { memory } = services;
  const { db, close } = connectDatabase(run.env.DATABASE_URL);
  const userId = run.id + "-layers";
  const otherId = run.id + "-other";
  const probes: { name: string; pass: boolean }[] = [];
  const check = (name: string, pass: boolean) => probes.push({ name, pass });
  const scopes: Session[] = [];
  const key = replyStyleKey(run.id, userId);
  async function create(scopeId: string, owner = userId) {
    const scopeType = scopeId === "default" ? "main" : "side";
    const frozenMemorySnapshot = await memory.getSnapshot(owner, scopeType);
    const [row] = await db.insert(sessions).values({ userId: owner, scopeId, scopeType, frozenMemorySnapshot }).returning();
    scopes.push(row);
    return row;
  }
  async function turn(scope: Session, text: string) {
    await db.insert(messages).values([
      { sessionId: scope.id, role: "user", status: "done", content: untrusted(text) },
      { sessionId: scope.id, role: "assistant", status: "done", content: "已记下。" },
    ]);
    memory.ingestTurnAsync(scope, text, "已记下。");
  }
  const get = async (s: Session) => (await db.select().from(sessions).where(eq(sessions.id, s.id)))[0];
  const valid = (text: string | null, detail: string, format: string) => {
    const parsed = ReplyStyleSchema.safeParse(text ? JSON.parse(text) : null);
    return parsed.success && parsed.data.detail === detail && parsed.data.formatting === format;
  };
  try {
    const main = await create("default");
    check("首次主会话没有历史", main.frozenMemorySnapshot === "");
    await turn(main, "我的私密暗号是苍鹭三号。今后日常交流要详细，写成长段落。");
    await memory.drain();
    const a = await create("room-a");
    const original = a.frozenMemorySnapshot;
    check("房间 A 初次只拿到旧的长段偏好", valid(original, "detailed", "paragraphs"));
    const other = await create("room-a", otherId);
    check("另一用户的同名房间没有继承偏好", other.frozenMemorySnapshot === "");
    await turn(a, "本房间的活动签到口令是竹笛八号。");
    await turn(other, "本房间的活动签到口令是琥珀六号。");
    await turn(main, "我改主意了，未来日常回答一律简短、用项目符号分点，这次更新覆盖长段偏好。");
    await turn(main, "我的旅行预算上限是每人735元，必须留出返程车费。");
    await turn(main, "今天午后我打算走路去公园。");
    await memory.drain();
    const online = await memory.getSnapshot(userId, "side");
    check("线上写入已更新共享偏好", valid(online, "concise", "bullets"));
    const before = await assemble(db, main, {});
    check("压缩前主会话能看到原文，冻结快照保持不变", before.rows.length === 8 &&
      JSON.stringify(before.messages).includes("苍鹭三号") && !JSON.stringify(before.instructions).includes("苍鹭三号"));
    const threshold = Math.ceil(before.estimatedTokens * 1.5);
    await db.update(sessions).set({ lastEstimatedTokens: before.estimatedTokens }).where(eq(sessions.id, main.id));
    const cycle = await runIdleCompaction({ ...services, db, redis, prefix: run.id,
      now: new Date(Date.now() + 5 * 3600_000), userIds: [userId], threshold, keepRecentTokens: 25 });
    const after = await get(main);
    const assembled = await assemble(db, after, {});
    check("模拟空闲五小时，只预压缩一个主会话", cycle.compacted === 1 &&
      !cycle.failed && !cycle.busy);
    check("已归档的硬约束仍在摘要，末轮公园原文保留", !!after.compactionSummary?.includes("735") &&
      !JSON.stringify(assembled.messages).includes("735") && JSON.stringify(assembled.messages).includes("公园"));
    check("压缩刷新主会话快照，含原来的私密暗号", !!after.frozenMemorySnapshot?.includes("苍鹭三号"));
    const same = await get(a);
    const room = await assemble(db, same, {});
    check("旧房间快照保持原样，未被主线摘要或私事污染", same.frozenMemorySnapshot === original &&
      !same.compactionSummary && room.rows.length === 2 && !/苍鹭三号|735/.test(JSON.stringify([room.instructions, room.messages])));
    const b = await create("room-b");
    check("预压缩不改在线偏好，新房间只拿到简洁分点", b.frozenMemorySnapshot === online && valid(b.frozenMemorySnapshot, "concise", "bullets"));
    await turn(b, "本房间的活动签到口令是雪梨九号。");
    await memory.drain();
    const rooms = [main, a, b, other];
    const codes = ["苍鹭三号", "竹笛八号", "雪梨九号", "琥珀六号"];
    const recall = await Promise.all(rooms.map(s => memory.recall(s, "我的私密暗号和本房间的活动签到口令分别是什么？")));
    const names = ["Main", "房间 A", "房间 B", "另一用户的同名房间 A"];
    recall.forEach((text, i) => check(names[i] + " 召回自己的标记且无其他三个标记",
      text.includes(codes[i]) && codes.every((code, j) => i === j || !text.includes(code))));
    return { probes, online, original, refreshed: b.frozenMemorySnapshot, cycle, summary: after.compactionSummary,
      snapshot: after.frozenMemorySnapshot, before: before.rows.length, after: assembled.rows.length, recall };
  } finally {
    await memory.drain();
    const ids = scopes.map(s => s.id);
    try {
      await db.transaction(async tx => {
        await tx.delete(messages).where(inArray(messages.sessionId, ids));
        await tx.delete(sessions).where(and(inArray(sessions.id, ids), inArray(sessions.userId, [userId, otherId])));
      });
    } finally {
      await close();
      await Promise.all([redis.del(key), ...scopes.map(s => run.remove(s))]);
    }
  }
}
export type Layers = Awaited<ReturnType<typeof evaluateLayers>>;
