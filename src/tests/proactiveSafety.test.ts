import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { discoveryTurns, followUps, messages, sessions } from "../db/schema";
import { generationKeys } from "../gateway/debouncer";
import { parseProactiveConfig } from "../proactive/config";
import { discovery } from "../proactive/discovery";
import { runDiscovery } from "../proactive/discoveryWorker";
import { runFollowUp } from "../proactive/run";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { call, finish, generated, MockLanguageModelV4, modelStream, reply } from "./model";

const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
const dueAt = day + "T10:00:00.000Z";
const reminder = "提醒我核对展会场地";
const schedule = (requestQuote: string, objective = "核对展会场地", at = dueAt) =>
  modelStream(call("schedule_follow_up", { requestQuote, objective, direct: true, dueAt: at }), finish("tool-calls"));
const open = {
  turn: 1, operation: "schedule", stance: "open", followUpRef: null, quote: "展会场地还未定。",
  basis: "未定", matter: { subject: "展会", aspect: "场地" }, objective: "核对展会场地",
  reviewDate: day, reviewTime: null,
};
const close = { ...open, operation: "close", stance: "withdrawn", quote: "展会场地不用再跟进了。",
  basis: "不用再跟进", followUpRef: "fu_1", reviewDate: null };

async function setup(...stream: ReturnType<typeof modelStream>[]) {
  const model = new MockLanguageModelV4({ doStream: stream });
  const config = parseProactiveConfig(JSON.stringify({
    discovery: { mode: "current", policy: "Review unfinished issues", batchSize: 1, tools: [] },
  }));
  const f = await gatewayFixture(model, undefined, undefined, 5, { proactive: config });
  const { db, redis, userId, env: { REDIS_PREFIX: prefix } } = f;
  const [session] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
  const sessionId = session.id;
  const options = { config, prefix, db, redis, model, dispatch: f.tasks.dispatch,
    memory: { async getSnapshot() { return ""; }, async recall() { return ""; } } };
  const items = () => db.select().from(followUps).where(eq(followUps.sessionId, sessionId));
  const wake = (item: typeof followUps.$inferSelect) =>
    runFollowUp({ ...options, now: () => item.nextAt }, item.id, item.revision);
  async function chat(text: string) {
    await sse(await f.post("/chat/stream", { text, scope: main })).next("done");
  }
  async function turn(content: string) {
    const [input] = await db.insert(messages).values({ sessionId, role: "user", content, status: "done" }).returning();
    await db.insert(discoveryTurns).values({ messageId: input.id, sessionId, namespace: prefix });
    return input.id;
  }
  async function scan(change: object, during?: () => Promise<void>) {
    const model = new MockLanguageModelV4({ doGenerate: async () => {
      await during?.();
      return generated({ type: "text", text: JSON.stringify({ changes: [change] }) });
    } });
    return runDiscovery({ ...options, model }, sessionId);
  }
  return { ...f, stream, chat, items, wake, turn, scan, sessionId, prefix, processor: discovery(db, prefix, config)! };
}

test("a quoted body after a direct request is allowed", async () => {
  const text = "请在三天后十点提醒我，提醒正文只写「归还借书卡」。";
  const f = await setup(schedule(text, "归还借书卡"), reply("OK"));
  try {
    await f.chat(text);
    expect(await f.items()).toHaveLength(1);
  } finally { await f.close(); }
});

test("same turn and same time preserve two requested bodies but collapse an exact retry", async () => {
  const text = "三天后十点提醒我交表和取件，各提醒一次";
  const f = await setup(schedule(text, "交表"), schedule(text, "取件"), schedule(text, "交表"), reply("OK"));
  try {
    await f.chat(text);
    const items = await f.items();
    expect(items.map(r => r.objective).sort()).toEqual(["交表", "取件"]);
    for (const item of items) {
      expect(await f.wake(item)).toBe("notify");
      expect(await f.wake(item)).toBe("stale");
    }
    const body = await (await f.get("/inbox")).json();
    expect(body.messages.map((m: { content: string }) => m.content).sort()).toEqual(["交表", "取件"]);
  } finally { await f.close(); }
});

test("two separate affirmative requests can each cite their own clause", async () => {
  const f = await setup(schedule("提醒我交表", "交表"), schedule("提醒我取件", "取件"), reply("OK"));
  try {
    await f.chat("提醒我交表，同时提醒我取件");
    expect((await f.items()).map(r => r.objective).sort()).toEqual(["交表", "取件"]);
  } finally { await f.close(); }
});

for (const legacy of [false, true]) {
  test("a busy wake during discovery must not drop a withdrawal, legacy=" + legacy, async () => {
    const f = await setup();
    try {
      await f.turn(open.quote);
      await f.scan(open);
      const [item] = await f.items();
      if (legacy) await f.db.update(followUps).set({ matter: open.matter }).where(eq(followUps.id, item.id));
      const withdrawal = await f.turn(close.quote);
      const result = await f.scan(close, async () => {
        const key = generationKeys(f.prefix, f.sessionId).pending;
        await f.redis.set(key, "busy");
        try { expect(await f.wake(item)).toBe("deferred"); } finally { await f.redis.del(key); }
      });
      expect(result?.proposals).toHaveLength(1);
      const [input] = await f.db.select().from(discoveryTurns).where(eq(discoveryTurns.messageId, withdrawal));
      expect(input.processedAt !== null).toBeTrue();
      const [current] = await f.items();
      expect(current.state).toBe("closed");
      expect(await f.wake(current)).toBe("stale");
    } finally { await f.close(); }
  });
}

test("an identical later grant survives an older withdrawal even after a deferral", async () => {
  const f = await setup();
  try {
    await f.turn(open.quote);
    await f.scan(open);
    const plan = async (user: string) => (await f.processor.plan(f.sessionId, [{
      id: await f.turn(user), user, sessionId: f.sessionId, assistant: "", timestamp: new Date().toISOString(),
    }]))!;
    const late = (await plan(close.quote)).validate([close]);
    const renewed = (await plan(open.quote)).validate([{ ...open, followUpRef: "fu_1" }]);
    expect(late).toHaveLength(1);
    expect(renewed).toHaveLength(1);
    await f.processor.save(f.sessionId, renewed);
    const [current] = await f.items();
    expect(current.revision).toBe(1);
    const key = generationKeys(f.prefix, f.sessionId).pending;
    await f.redis.set(key, "busy");
    try { expect(await f.wake(current)).toBe("deferred"); } finally { await f.redis.del(key); }
    await f.processor.save(f.sessionId, late);
    expect((await f.items())[0]).toMatchObject({ revision: 2, state: "ready" });
  } finally { await f.close(); }
});

for (const cancel of [false, true]) {
  test("late discovery respects an intervening explicit reminder, cancelled=" + cancel, async () => {
    const text = "取消展会场地提醒";
    let id = "";
    const f = await setup(schedule(reminder), reply("OK"));
    try {
      await f.turn(open.quote);
      await f.scan(open, async () => {
        await f.chat(reminder);
        id = (await f.items())[0].id;
        if (cancel) {
          f.stream.push(modelStream(call("list_follow_ups", {}), finish("tool-calls")), modelStream(call("cancel_follow_up", { id, requestQuote: text }), finish("tool-calls")), reply("OK"));
          await f.chat(text);
        }
      });
      const rows = await f.items();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id, source: "user", state: cancel ? "closed" : "ready" });
    } finally { await f.close(); }
  });
}

test("an unrelated grant cannot suppress a late candidate", async () => {
  const text = "提醒我核对展会预算";
  const f = await setup(schedule(text, "核对展会预算"), reply("OK"));
  try {
    await f.turn(open.quote);
    await f.scan(open, () => f.chat(text));
    expect((await f.items()).map(r => r.source).sort()).toEqual(["discovered", "user"]);
  } finally { await f.close(); }
});

test("cancelling a reminder does not prevent a new grant in a later turn", async () => {
  const text = "取消展会场地提醒";
  const f = await setup(schedule(reminder), reply("OK"));
  try {
    await f.chat(reminder);
    const [old] = await f.items();
    f.stream.push(modelStream(call("list_follow_ups", {}), finish("tool-calls")), modelStream(call("cancel_follow_up", { id: old.id, requestQuote: text }), finish("tool-calls")),
      reply("OK"), schedule(reminder), reply("OK"));
    await f.chat(text);
    await f.chat(reminder);
    expect(await f.wake(old)).toBe("stale");
    const active = (await f.items()).filter(r => r.state === "ready");
    expect(active).toHaveLength(1);
    expect(await f.wake(active[0])).toBe("notify");
  } finally { await f.close(); }
});

test("a delivered explicit turn cannot be rediscovered, but a later new turn can", async () => {
  const text = "提醒我核对展会场地";
  const f = await setup(schedule(text), reply("OK"));
  try {
    await f.chat(text);
    const [item] = await f.items();
    expect(await f.wake(item)).toBe("notify");
    await f.scan({ ...open, quote: text, basis: "核对" });
    expect(await f.items()).toHaveLength(1);
    await f.turn(open.quote);
    await f.scan(open);
    expect((await f.items()).filter(r => r.source === "discovered")).toHaveLength(1);
  } finally { await f.close(); }
});

test("overlap with a user reminder must not suppress a targeted discovery closure", async () => {
  const f = await setup(schedule(reminder), reply("OK"));
  try {
    await f.turn(open.quote);
    await f.scan(open);
    await f.turn(close.quote);
    await f.chat(reminder);
    await f.scan(close);
    const rows = await f.items();
    expect(rows.find(r => r.source === "discovered")?.state).toBe("closed");
    expect(rows.find(r => r.source === "user")?.state).toBe("ready");
  } finally { await f.close(); }
});

for (const [label, quote, at] of [
  ["expired full request", reminder, new Date(0).toISOString()],
  ["absent clause", "提醒我核对展会预算", dueAt],
]) {
  test("gateway refuses a schedule with " + label, async () => {
    const f = await setup(schedule(quote, "核对展会场地", at), reply("OK"));
    try {
      await f.chat(reminder);
      expect(await f.items()).toEqual([]);
      const receipts = (await f.rows(f.sessionId)).filter(m => m.toolName === "schedule_follow_up");
      expect(receipts.map(m => JSON.parse(m.content!).value)).toEqual([{ status: "clarify" }]);
    } finally { await f.close(); }
  });
}

for (const [label, text, quote, body, other] of [
  ["missing English evidence", "Please remind me to pack.", "remind me to pack", "pack", "remind me tomorrow"],
  ["unrelated third action", "提醒我交表，同时提醒我取件。", "提醒我取件", "取件", reminder],
]) {
  test("gateway keeps receipts and delivered bodies separate: " + label, async () => {
    const f = await setup(schedule(other), reply("OK"));
    try {
      await f.chat(text);
      expect(await f.items()).toEqual([]);
      const receipts = async () => (await f.rows(f.sessionId)).filter(m => m.toolName === "schedule_follow_up")
        .map(m => JSON.parse(m.content!).value);
      expect(await receipts()).toEqual([{ status: "clarify" }]);
      f.stream.push(schedule(quote, body), schedule(other), schedule(quote, body), reply("OK"));
      await f.chat(text);
      const items = await f.items();
      expect(items).toMatchObject([{ source: "user", direct: true, objective: body, evidence: quote }]);
      expect(await receipts()).toEqual([{ status: "clarify" }, { status: "scheduled", id: items[0].id, dueAt },
        { status: "clarify" }, { status: "already_scheduled_this_turn" }]);
      expect(await f.wake(items[0])).toBe("notify");
      expect(await f.wake(items[0])).toBe("stale");
      expect((await (await f.get("/inbox")).json()).messages).toMatchObject([{ content: body }]);
    } finally { await f.close(); }
  });
}
