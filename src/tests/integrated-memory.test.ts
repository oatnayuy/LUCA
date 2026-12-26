import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { formatUserMessage } from "../context/assembler";
import { discoveryTurns, messages, sessions } from "../db/schema";
import { createHindsightMemory } from "../memory/hindsight";
import { memoryKey, memoryWriteLock, sessionQueueKey } from "../memory/scope";
import { createMemoryService } from "../memory/service";
import type { FactWrite } from "../memory/store";
import { parseProactiveConfig } from "../proactive/config";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { add, fact, fixtures, mainScope, script } from "./memoryPagesFixture";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";
import { topicModel } from "./topicFixture";

const fixture = fixtures();
const step = (name: string, input = {}) => modelStream(call(name, input), finish("tool-calls"));
const side = { scopeType: "side", scopeId: "春游" } as const;

test("a Side hit cancels a staged page, blocks further writes and retains only the new user claim", async () => {
  const pages = fixture(add);
  const { redis, prefix } = pages.options;
  const saved: FactWrite[] = [];
  const preference = "我坐高铁习惯选靠窗座位。";
  const quote = "邀请函结尾是「春水初生，山路相逢」。";
  const answer = "末句说的是山间相遇。";
  const user = "请把出行安排做成专题页，顺便翻翻春游那边邀请函的结尾。另外，" + preference;
  const model = new MockLanguageModelV4({ doStream: [
    step("request_memory", { goal: "organize" }), modelStream(call("search_side_messages", { query: "邀请函" }),
      call("request_memory", { goal: "remember" }), finish("tool-calls")),
    step("request_memory", { goal: "remember" }), reply(answer),
  ] });
  const extractor = script({ limits: [], communication: [], ignore: [], defer: [],
    facts: [{ turn: 1, text: preference, entities: [] }] });
  const memory = createMemoryService({ prefix, redis, model: extractor, adapter: () => ({
    async catalog() { throw new Error("Unexpected directory"); }, async save() { throw new Error("Unexpected topic"); },
    async saveFacts(rows) { saved.push(...rows); }, async lookup() { return []; }, async searchNotes() { return []; },
  }) });
  const f = await gatewayFixture(model, memory, undefined, 5, {
    memoryPages: pages.pages, allowedSideRooms: () => [side.scopeId],
    proactive: parseProactiveConfig(JSON.stringify({ discovery: { policy: "Review commitments" } })),
  });
  try {
    const [room] = await f.db.insert(sessions).values({ ...side, userId: f.userId }).returning();
    await f.db.insert(messages).values({ sessionId: room.id, isCompacted: true, role: "user",
      status: "done", content: formatUserMessage(quote, new Date(), []) });
    const stream = sse(await f.post("/chat/stream", { scope: main, text: user }));
    const { sessionId, generationId } = (await stream.next("ready")).data;
    await stream.next("done");
    await stream.close();
    await memory.flush(room);
    const bank = memoryKey(prefix, room);
    const rows = await f.rows(sessionId);
    const history = JSON.parse((await redis.get(prefix + ":topics:" + sessionQueueKey(bank, sessionId) + ":history"))!);
    expect(JSON.stringify(model.doStreamCalls[2].prompt)).toContain(quote);
    expect(model.doStreamCalls[2].tools?.map(t => t.name)).toEqual(["read_side_message", "search_side_messages"]);
    expect(pages.model.doGenerateCalls).toHaveLength(0);
    expect(pages.calls.map(c => c.method)).toEqual([]);
    expect(pages.banks.size).toBe(0);
    expect(rows.filter(r => r.role === "tool").map(r => r.toolName)).toEqual(["request_memory"]);
    expect(saved).toEqual([{ text: preference, entities: [],
      source: { sessionId, id: generationId, timestamp: rows[0].createdAt.toISOString() } }]);
    expect(history.previous).toMatchObject([{ user, assistant: "", explicit: false, noPage: true }]);
    expect(await f.db.select().from(discoveryTurns).where(eq(discoveryTurns.messageId, generationId)))
      .toMatchObject([{ replyId: null }]);
    const durable = JSON.stringify({ rows, history, saved, pages: pages.model.doGenerateCalls, inputs: extractor.doGenerateCalls },
      (_, value) => typeof value === "bigint" ? String(value) : value);
    for (const hidden of [quote, answer, "山路相逢", "山间相遇"]) expect(durable).not.toContain(hidden);
  } finally { await f.close(); await pages.server.stop(true); }
});

test("Side reads only verified page records and can still recall a correction when the page API fails", async () => {
  const pages = fixture(add);
  const correction = fact("春游改到南门集合。", 2);
  pages.state.hits.push(correction);
  pages.state.rows.push(correction);
  let id = "", n = 0;
  const model = new MockLanguageModelV4({ async doStream() {
    switch (n++) {
      case 0: case 2: return step("read_memory_page", { pageId: id });
      case 3: return step("recall_memory", { query: "春游集合地点" });
      default: return reply("南门。");
    }
  } });
  const memory = createHindsightMemory({ ...pages.options, model: script() });
  const f = await gatewayFixture(model, memory, undefined, 5, { memoryPages: pages.pages });
  try {
    const home = pages.pages({ ...mainScope, userId: f.userId });
    const create = await home.prepare("请整理出行专题。");
    id = (await create!()).page.pageId;
    const ask = async () => (await f.post("/chat/stream", { scope: side, text: "查一下春游在哪里集合。" })).text();
    expect(await ask()).toContain("event: done");
    const prompt = JSON.stringify(model.doStreamCalls[1].prompt.at(-1));
    expect(prompt).toContain(correction.text);
    expect(prompt.indexOf(correction.text)).toBeLessThan(prompt.indexOf("北门"));
    for (const hidden of [correction.id, correction.metadata.message_id, correction.document_id, "session_id", "message_id"])
      expect(prompt).not.toContain(hidden);
    expect(model.doStreamCalls[0].tools?.map(t => t.name)).not.toContain("search_side_messages");
    pages.state.fail = "/pages/tree";
    expect(await ask()).toContain("event: done");
    expect(JSON.stringify(model.doStreamCalls[3].prompt.at(-1))).toContain("unavailable");
    const recalled = JSON.stringify(model.doStreamCalls[4].prompt.at(-1));
    expect(recalled).toContain(correction.text);
    expect(recalled.indexOf(correction.text)).toBeLessThan(recalled.indexOf("北门"));
    expect(pages.calls.at(-1)?.path).toBe("/memories/recall");
  } finally { await f.close(); await pages.server.stop(true); }
});

test("explicit page initialization waits for an active fact writer from another room", async () => {
  const pages = fixture();
  const { prefix, redis } = pages.options;
  const claimed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const memory = createMemoryService({ prefix, redis, model: topicModel(), adapter: () => ({
    async catalog() { throw new Error("Unexpected directory"); }, async save() { throw new Error("Unexpected topic"); },
    async saveFacts() { claimed.resolve(); await release.promise; }, async lookup() { return []; }, async searchNotes() { return []; },
  }) });
  const room = { ...mainScope, id: "another", scopeType: "side" } as const;
  memory.ingestTurnAsync(room, "我想周末去爬山。", "好的。");
  const writing = memory.flush(mainScope);
  try {
    await claimed.promise;
    expect(await redis.get(memoryWriteLock(prefix, memoryKey(prefix, mainScope)))).toBeTruthy();
    const opening = pages.main.initialize();
    await Bun.sleep(100);
    expect(pages.calls).toEqual([]);
    release.resolve();
    await Promise.all([opening, writing]);
    expect(pages.first().length).toBeGreaterThan(0);
  } finally { release.resolve(); await writing; await pages.server.stop(true); }
});
