import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { carePreferences, discoveryTurns, followUps, messages, sessions } from "../db/schema";
import { parseProactiveConfig } from "../proactive/config";
import { careTiming, screenCare } from "../proactive/care";
import { runDiscovery } from "../proactive/discoveryWorker";
import { runFollowUp } from "../proactive/run";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { generated, MockLanguageModelV4, reply } from "./model";

const output = (value: unknown) => generated({ type: "text", text: JSON.stringify(value) });
const empty = { disable: false, forbidden: [], mute: [], keep: [], moves: [], candidate: null };
const start = new Date("2027-04-01T09:00:00Z");
const event = { turn: 1, topic: "陶艺课", quote: "明晚九点陶艺课结束，我怕杯子裂了",
  kind: "event", end: "2027-04-02T21:00:00Z" };
const config = parseProactiveConfig(JSON.stringify({ side: true, discovery: {
  mode: "care", policy: "Only real personal events or feelings.", batchSize: 1,
} }));

async function setup() {
  const f = await gatewayFixture(new MockLanguageModelV4({ doStream: async () => reply("ok") }),
    undefined, undefined, 5, { proactive: config });
  const { db, userId, redis } = f, prefix = f.env.REDIS_PREFIX;
  const set = async (enabled: boolean) => expect(await (await f.post("/care", { enabled })).json()).toEqual({ enabled });
  const [session] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
  const sessionId = session.id;
  const options = { db, redis, prefix, config, dispatch: f.tasks.dispatch,
    memory: { async recall() { return ""; }, async getSnapshot() { throw Error("no frozen snapshot"); } } };
  const insert = async (content: string, createdAt = start) => {
    const [row] = await db.insert(messages).values({ role: "user", status: "done", sessionId, content, createdAt }).returning();
    await db.insert(discoveryTurns).values({ namespace: prefix, sessionId, messageId: row.id, care: true, careAllowed: true });
    return row;
  };
  const scan = (value: object, now = start) => runDiscovery({ ...options, now: () => now,
    model: new MockLanguageModelV4({ doGenerate: [output({ ...empty, ...value })] }) }, sessionId);
  const items = () => db.select().from(followUps).where(eq(followUps.sessionId, sessionId));
  async function seed() {
    await set(true);
    await insert(event.quote);
    expect((await scan({ candidate: event }))?.proposals).toHaveLength(1);
    return (await items())[0];
  }
  return { ...f, options, sessionId, insert, items, scan, seed, set };
}

test("care requires Main opt-in at capture, does not backfill, and revocation erases pending references", async () => {
  const f = await setup();
  try {
    const chat = async (scope: object) => sse(await f.post("/chat/stream", { text: "today", scope })).next("done");
    const queued = () => f.db.select().from(discoveryTurns).where(eq(discoveryTurns.namespace, f.options.prefix));
    expect(await (await f.get("/care")).json()).toEqual({ available: true, enabled: false });
    await chat(main);
    await f.set(true);
    await chat({ scopeType: "side", scopeId: "elsewhere" });
    expect(await queued()).toHaveLength(0);
    await chat(main);
    expect(await queued()).toMatchObject([{ care: true, sessionId: f.sessionId }]);
    const model = new MockLanguageModelV4();
    expect(await runDiscovery({ ...f.options, model }, f.sessionId)).toBeUndefined();
    const [turn] = await queued();
    const controls = new MockLanguageModelV4({ doGenerate: [output({ disable: false, pauses: [] })] });
    await screenCare(f.db, f.options.prefix, controls, "UTC")([{ id: turn.messageId, scopeType: "main", sessionId: f.sessionId,
      user: "today", timestamp: start.toISOString(), explicit: false, assistant: "" }],
      { restricted: [turn.messageId], ignored: [turn.messageId], deferred: [], candidates: [], groups: [] });
    expect((await runDiscovery({ ...f.options, model }, f.sessionId))?.proposals).toEqual([]);
    expect(model.doGenerateCalls).toHaveLength(0);
    await chat(main);
    await f.set(false);
    await f.set(true);
    expect(await queued()).toHaveLength(0);
  } finally { await f.close(); }
});

test("evening finish rolls forward, only the original chat sees one check, review gets dated evidence", async () => {
  const f = await setup();
  try {
    const row = await f.seed();
    expect(row.dueAt.toISOString()).toBe("2027-04-03T08:00:00.000Z");
    const answer = "杯子出窑的时候还好吗？";
    const model = new MockLanguageModelV4({ doGenerate: [output({ text: answer }), output({ approve: true })] });
    const wake = () => runFollowUp({ ...f.options, model, now: () => row.dueAt,
      config: { ...config, discovered: { ...config.discovered, review: true } } }, row.id, row.revision);
    expect(await wake()).toBe("notify");
    expect(await wake()).toBe("stale");
    expect(JSON.stringify(model.doGenerateCalls[1].prompt)).toContain("2027-04-01T09");
    expect((await (await f.get("/inbox")).json()).messages).toHaveLength(0);
    expect((await (await f.get("/inbox?sessionId=" + f.sessionId)).json()).messages)
      .toMatchObject([{ content: answer, source: "discovered" }]);
    expect((await f.rows(f.sessionId)).filter(r => r.role === "assistant")).toHaveLength(1);
    expect((await f.items())[0]).toMatchObject({ state: "closed", evidence: null, matter: null });
  } finally { await f.close(); }
});

test("a pending update blocks sending, a move revises one item, scoped stop survives new turns", async () => {
  const f = await setup();
  try {
    const row = await f.seed();
    const quote = "那个改到下周五晚上八点结束";
    const later = new Date("2027-04-03T07:59:00Z");
    await f.insert(quote, later);
    const model = new MockLanguageModelV4();
    expect(await runFollowUp({ ...f.options, model, now: () => row.dueAt }, row.id, row.revision)).toBe("deferred");
    await f.scan({ moves: [{ ref: 1, turn: 1, quote, end: "2027-04-09T20:00:00Z" }] }, later);
    expect(await f.items()).toMatchObject([{ id: row.id, revision: 2, dueAt: new Date("2027-04-10T08:00:00Z") }]);
    await f.insert("四月底前别再问我陶艺课了", row.dueAt);
    await f.scan({ mute: [{ turn: 1, topic: event.topic, until: "2027-05-01T00:00:00Z" }] }, row.dueAt);
    expect(await f.items()).toMatchObject([{ state: "closed", evidence: null, matter: null }]);
    await f.insert(event.quote, row.dueAt);
    expect((await f.scan({ candidate: { ...event, end: "2027-04-04T21:00:00Z" } }, row.dueAt))?.proposals).toEqual([]);
    expect(model.doGenerateCalls).toHaveLength(0);
  } finally { await f.close(); }
});

test("review of a moved event distinguishes an accepted change from a newer conflicting fact", async () => {
  for (const clear of [true, false]) {
    const f = await setup();
    try {
      const first = await f.seed();
      const quote = "那场改成四月六号下午三点结束";
      await f.insert(quote, new Date("2027-04-01T11:00:00Z"));
      await f.scan({ moves: [{ ref: 1, turn: 1, quote, end: "2027-04-06T15:00:00Z" }] });
      const [latest] = await f.items();
      expect(latest.id).toBe(first.id);
      const model = new MockLanguageModelV4({ doGenerate: [output({ clear }), output({ text: "杯子还好吗？" })] });
      const memory = { ...f.options.memory, async recall() { return clear ? quote : "又改到五月"; } };
      const result = await runFollowUp({ ...f.options, model, memory, now: () => latest.dueAt }, latest.id, latest.revision);
      expect(result).toBe(clear ? "notify" : "complete");
      const decision = JSON.stringify(model.doGenerateCalls[0].prompt);
      expect(decision).toContain("2027-04-06T15:00:00Z");
      expect(decision).toContain(quote);
      expect(decision).toContain("accepted change");
      expect(model.doGenerateCalls).toHaveLength(clear ? 2 : 1);
    } finally { await f.close(); }
  }
});

test("a retention veto can pause an approved subject without importing the rejected quote", async () => {
  const f = await setup();
  try {
    const row = await f.seed();
    const user = "这个月先别再问我了，别留这句话。";
    const [m] = await f.db.insert(messages).values({ sessionId: f.sessionId, role: "user", status: "done",
      content: user, createdAt: start }).returning();
    await f.db.insert(discoveryTurns).values({ namespace: f.options.prefix, sessionId: f.sessionId,
      messageId: m.id, care: true });
    const until = "2027-05-01T00:00:00Z";
    const controls = new MockLanguageModelV4({ doGenerate: [output({ disable: false, pauses: [{ ref: 1, until }] })] });
    await screenCare(f.db, f.options.prefix, controls, "UTC")([{ id: m.id, scopeType: "main", sessionId: f.sessionId,
      user, timestamp: start.toISOString(), explicit: false, assistant: "" }],
      { restricted: [m.id], ignored: [m.id], deferred: [], candidates: [], groups: [] });
    const model = new MockLanguageModelV4();
    await runDiscovery({ ...f.options, model, now: () => start }, f.sessionId);
    expect(model.doGenerateCalls).toHaveLength(0);
    const [pref] = await f.db.select().from(carePreferences).where(eq(carePreferences.sessionId, f.sessionId));
    expect(pref.muted).toEqual([{ topic: event.topic, until }]);
    expect(await f.items()).toMatchObject([{ id: row.id, state: "closed", evidence: null }]);
    await f.insert(event.quote);
    expect((await f.scan({ candidate: event }))?.proposals).toEqual([]);
  } finally { await f.close(); }
});

test("excluded text cannot seed care even if proposed or recycled from another turn", async () => {
  const f = await setup();
  try {
    await f.set(true);
    await f.insert(event.quote + "。别记。");
    await f.scan({ forbidden: [1], candidate: event });
    await f.insert("明天再说吧");
    const model = new MockLanguageModelV4({ doGenerate: [output({ ...empty, candidate: event })] });
    await runDiscovery({ ...f.options, model, now: () => start }, f.sessionId);
    expect(JSON.stringify(model.doGenerateCalls)).not.toContain(event.topic);
    expect(await f.items()).toHaveLength(0);
    expect(await f.db.select().from(discoveryTurns).where(eq(discoveryTurns.sessionId, f.sessionId))).toHaveLength(0);
  } finally { await f.close(); }
});

test("shared facts can veto, never enter the writer, and opt-out during inference prevents delivery", async () => {
  for (const clear of [false, true]) {
    const f = await setup();
    try {
      const row = await f.seed();
      const secret = "private shared result";
      let calls = 0;
      const model = new MockLanguageModelV4({ doGenerate: async () => {
        if (++calls === 1) return output({ clear });
        await f.set(false);
        return output({ text: "How did it go?" });
      } });
      const result = await runFollowUp({ ...f.options, model, now: () => row.dueAt,
        memory: { ...f.options.memory, async recall() { return secret; } } }, row.id, row.revision);
      expect(result).toBe(clear ? "stale" : "complete");
      expect(calls).toBe(clear ? 2 : 1);
      expect(JSON.stringify(model.doGenerateCalls[0])).toContain(secret);
      expect(JSON.stringify(model.doGenerateCalls.slice(1))).not.toContain(secret);
      expect(await f.rows(f.sessionId)).toHaveLength(1);
    } finally { await f.close(); }
  }
});

test("short feelings expire, same-purpose reminder wins, disabling care preserves other requests", async () => {
  const window = config.discovery!.window;
  expect(careTiming("emotion", null, start, start, "UTC", window)?.dueAt).toEqual(new Date("2027-04-02T08:00:00Z"));
  expect(careTiming("emotion", null, start, new Date("2027-04-03"), "UTC", window)).toBeUndefined();
  expect(careTiming("event", null, start, start, "UTC", window)).toBeUndefined();
  const f = await setup();
  try {
    const row = await f.seed();
    const [same, other] = await f.db.insert(followUps).values([event.topic + "结束后问我", "还书"].map(objective => ({
      sessionId: f.sessionId, namespace: f.options.prefix, key: "user:" + crypto.randomUUID(),
      source: "user" as const, objective, dueAt: row.dueAt, nextAt: row.dueAt, direct: true,
    }))).returning();
    const opts = { ...f.options, model: new MockLanguageModelV4(), now: () => row.dueAt };
    expect(await runFollowUp(opts, row.id, 0)).toBe("complete");
    await f.insert("以后都不要主动关心我了");
    await f.scan({ disable: true });
    expect(await f.db.select().from(carePreferences).where(eq(carePreferences.sessionId, f.sessionId))).toEqual([]);
    for (const item of [same, other]) expect(await runFollowUp(opts, item.id, 0)).toBe("notify");
    expect((await f.rows(f.sessionId)).filter(r => r.role === "assistant").map(r => r.content))
      .toEqual([same.objective, other.objective]);
  } finally { await f.close(); }
});
