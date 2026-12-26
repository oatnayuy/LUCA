import { expect, test } from "bun:test";
import { pageJobs } from "../memory/pages/organizer";
import { originalUserText } from "../context/untrusted";
import { createHindsightMemory } from "../memory/hindsight";
import { topicBank } from "../memory/hindsight/store";
import { legacyTopicContext, recallContext } from "../memory/recall";
import { legacyMemoryKey, memoryKey, sessionQueueKey } from "../memory/scope";
import { createMemoryService } from "../memory/service";
import type { FactWrite, MemoryAdapter } from "../memory/store";
import { extractFacts } from "../memory/topics";
import type { Turn } from "../memory/topics";
import { gatewayFixture, main as mainRoom } from "./gatewayFixture";
import { generated, MockLanguageModelV4, reply } from "./model";
import { testTopicStore, topicModel } from "./topicFixture";

const redis = testTopicStore();
const main = { id: "start", scopeType: "main", userId: "one" } as const;
const a = { ...main, id: "a", scopeType: "side" } as const;
const b = { ...a, id: "b" };
const claim = (turn: number, text: string, entities: string[] = []) => ({ turn, text, entities });
const answer = (changes: object) => generated({ type: "text",
  text: JSON.stringify({ limits: [], facts: [], communication: [], ignore: [], defer: [], ...changes }) });
const plan = (...changes: object[]) => new MockLanguageModelV4({ doGenerate: changes.map(answer) });
const style = { tone: null, detail: "concise", formatting: null };
const source = (messageId: string) => ({ messageId, explicit: false });

function adapterFor(save: (partition: string, facts: FactWrite[]) => Promise<void>): MemoryAdapter {
  return partition => ({
    async catalog() { throw new Error("Page index offline"); },
    async save() { throw new Error("Unexpected topic"); },
    async saveFacts(rows) { await save(partition, rows); },
    async lookup() { return []; }, async searchNotes() { return []; },
  });
}

test("flat extraction keeps source coverage, mixed turns and withdrawals without a topic", async () => {
  const t: Turn = { id: "m", sessionId: "s", scopeType: "main", timestamp: "2026-01-04", explicit: false,
    user: "翻译‘我住北区’。我家的猫叫栗子，它怕打雷。以后不用刻意简短了。", assistant: "要给它买个猫窝吗？" };
  const withdrawal = { ...claim(1, "用户撤回了回复要简短的偏好。"), style: { ...style, detail: "unspecified" as const } };
  const facts = [claim(1, "我家的猫叫栗子。", ["北区", "栗子", "栗子"]), claim(1, "栗子怕打雷。", ["栗子"])];
  const model = plan({ facts, communication: [withdrawal] });
  const result = await extractFacts(model, [t], []);
  expect(result.groups).toEqual([]);
  expect(result.facts?.map(f => f.source.id)).toEqual(["m", "m", "m"]);
  expect(result.facts?.map(f => f.entities)).toEqual([[], ["栗子"], ["栗子"]]);
  expect(result.styleChanges).toEqual([withdrawal.style]);
  const input = JSON.stringify(model.doGenerateCalls[0].prompt);
  expect(input).not.toContain("猫窝");
  expect(input).not.toContain("candidates");
  expect(input).toContain("栗子，它怕打雷");
  for (const invalid of [{}, { facts, ignore: [1] }, { facts, defer: [1] }, { facts: [claim(2, "无依据")] },
    { facts: [withdrawal] }, { communication: [{ ...withdrawal, style: { ...style, custom: "自由文本" } }] }]) {
    await expect(extractFacts(plan(invalid), [t], [])).rejects.toThrow();
  }
  const older = await extractFacts(plan({ communication: [withdrawal] }), [{ ...t, scopeType: undefined }], []);
  expect(older.facts).toEqual([]);
  expect(older.ignored).toEqual([t.id]);
  expect(older.styleChanges).toBeUndefined();
});

test("retention limits override a proposed fact, reply style, page and a mistaken defer", async () => {
  const t: Turn = { id: "t", sessionId: "s", scopeType: "main", timestamp: "2026-02-02", explicit: true,
    goal: "organize", user: "帮我写下周露营通知，今天用完就忘掉这些信息。", assistant: "" };
  const denied = { limits: [{ turn: 1, allow: [] }], facts: [claim(1, "下周露营")],
    communication: [{ ...claim(1, "喜欢简短回答"), style }], defer: [1] };
  const decision = await extractFacts(plan(denied), [t], []);
  expect(decision.facts).toEqual([]);
  expect(decision.styleChanges).toBeUndefined();
  expect(decision.ignored).toEqual(["t"]);
  expect(decision.deferred).toEqual([]);
  expect(pageJobs([t], decision)).toMatchObject([{ deferred: true, documents: [] }]);
  expect(pageJobs([{ ...t, goal: undefined }], decision)).toEqual([]);
});

test("mixed consent keeps only the independent original clause and no restricted context", async () => {
  const text = "我通常坐靠窗的位子";
  const model = plan({ limits: [{ turn: 1, allow: [text, "我在松林村"] }],
    facts: [claim(1, "我在松林村"), claim(1, "去看牙"), claim(1, text)] },
    { defer: [1] }, { facts: [claim(1, "合唱团改到周四")], ignore: [2] });
  const saved: FactWrite[] = [], recorded: string[] = [];
  const memory = createMemoryService({ prefix: crypto.randomUUID(), redis, model,
    topics: { async record(_, turns) { recorded.push(...turns.map(t => t.id)); } },
    adapter: adapterFor(async (_, rows) => { saved.push(...rows); }) });
  memory.ingestTurnAsync(a, "去看牙的路线别留。另外，我通常坐靠窗的位子，以后订票记着。", "看牙坐地铁。", source("private"));
  await memory.flush(a);
  memory.ingestTurnAsync(a, "改到周四。", "什么活动？", { ...source("later"), priorReply: "看牙坐地铁。" });
  await memory.flush(a);
  memory.ingestTurnAsync(a, "合唱团。", "行。", source("subject"));
  await memory.flush(a);
  expect(saved.map(f => f.text)).toEqual([text, "合唱团改到周四"]);
  expect(recorded).toEqual(["later", "subject"]);
  expect(JSON.stringify(model.doGenerateCalls.slice(1).map(c => c.prompt))).not.toMatch(/看牙|地铁/);
});

test("later refusal covers pending inputs and an incomplete source cannot grant retention", async () => {
  const model = plan({ defer: [1] }, { limits: [{ turn: 1, allow: [] }, { turn: 2, allow: [] }],
    facts: [claim(1, "游泳换到室内")], ignore: [2] }, { facts: [claim(1, "我在北区")] }, { ignore: [1] });
  const saved: FactWrite[] = [];
  const memory = createMemoryService({ prefix: crypto.randomUUID(), redis, model,
    adapter: adapterFor(async (_, rows) => { saved.push(...rows); }) });
  for (const [index, user] of ["换到室内。", "指游泳，这个调整别记。", "我在北区" + "。".repeat(8000) + "别留。", "好"].entries()) {
    memory.ingestTurnAsync(main, user, "好。", source(String(index)));
    await memory.flush(main);
  }
  expect(saved).toEqual([]);
  expect(model.doGenerateCalls).toHaveLength(4);
  expect(JSON.stringify(model.doGenerateCalls[1].prompt)).toContain("换到室内");
  expect(JSON.stringify(model.doGenerateCalls.slice(2).map(c => c.prompt))).not.toMatch(/游泳|室内/);
  expect(JSON.stringify(model.doGenerateCalls[3].prompt)).not.toContain("北区");
});

test("one account retains chunks without tags, corrects across rooms and never shares a local instruction", async () => {
  const prefix = crypto.randomUUID();
  const first = "这周六的羽毛球约在西馆。", time = "周六羽毛球晚上七点开始。";
  const update = "周六羽毛球场地从西馆改到东馆，开始时间不变。";
  const model = plan({ facts: [claim(1, first), claim(1, time)] }, {
    facts: [claim(1, update, ["东馆"])], communication: [{ ...claim(1, "这里只要简短回答。"), style }],
  }, { facts: [claim(1, "我的猫叫芋圆。")] }, { ignore: [1] });
  type Item = { content: string; document_id: string; timestamp: string; metadata: { session_id: string; message_id: string; source_timestamp: string } };
  const banks = new Map<string, Item[]>();
  const writes: unknown[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const path = new URL(request.url).pathname, bank = path.split("/")[4];
    const rows = banks.get(bank) ?? [];
    if (path.endsWith("/recall")) return Response.json({ results: rows.map(row =>
      ({ type: "world", text: row.content, mentioned_at: row.timestamp })) });
    if (request.method === "PUT") { writes.push(await request.json()); return Response.json({}); }
    if (path.endsWith("/memories")) {
      const body = await request.json();
      writes.push("retain");
      banks.set(bank, rows.concat(body.items));
      return Response.json({ success: true });
    }
    writes.push(path);
    return new Response(null, { status: 503 });
  } });
  try {
    const memory = createHindsightMemory({ prefix, baseURL: server.url.origin, redis, model });
    const other = { ...main, userId: "two" };
    memory.ingestTurnAsync(main, "这周六去西馆打羽毛球吧，晚上七点。", "好。", source("m1"));
    await memory.flush(a);
    expect(await memory.recall(a, "周六去哪儿打球？")).toContain("西馆");
    memory.ingestTurnAsync(a, "周六羽毛球改到东馆，时间不变。这个房间请简短点。", "好。", source("m2"));
    await memory.flush(b);
    const bank = memoryKey(prefix, main);
    expect(bank).toBe(legacyMemoryKey(prefix, main));
    expect(bank).not.toBe(legacyMemoryKey(prefix, a));
    expect(memoryKey("else", a)).not.toBe(bank);
    expect(await memory.getRevision!(main)).toBe("2");
    expect(await memory.getRevision!(b)).toBe("2");
    expect(await memory.getRevision!(other)).toBe("0");
    const rows = banks.get(bank)!;
    expect(rows.map(r => r.content)).toEqual([first, time, update]);
    expect(rows.map(r => r.document_id)).toEqual(["turn-m1-fact-0", "turn-m1-fact-1", "turn-m2-fact-0"]);
    expect(rows[2].metadata).toEqual({ session_id: a.id, message_id: "m2", source_timestamp: rows[2].timestamp });
    for (const row of rows) {
      expect("tags" in row).toBe(false);
      expect(row.metadata.source_timestamp).toBe(row.timestamp);
      expect(Number.isFinite(Date.parse(row.timestamp))).toBe(true);
    }
    for (const room of [main, b]) {
      const result = await memory.recall(room, "这周六去哪儿打羽毛球？几点？");
      expect(result).toContain(time);
      expect(result).toContain(update);
      expect(result).not.toContain("简短");
    }
    expect(await memory.getSnapshot(main.userId, "side")).toBe("");
    expect(await memory.getSnapshot(main.userId, "main")).toContain(update);
    const retain = [{ retain_extraction_mode: "chunks" }, "retain"];
    expect(writes).toEqual([...retain, ...retain]);
    expect(await memory.recall(other, "周六的羽毛球？")).toBe("");
    expect(writes.splice(0)).toEqual([...retain, ...retain]);
    memory.ingestTurnAsync(other, "我的猫叫芋圆。", "记下了。", source("other"));
    await memory.flush(other);
    expect(await memory.recall(other, "猫叫什么？")).toContain("芋圆");
    expect(await memory.recall(a, "猫叫什么？")).not.toContain("芋圆");
    memory.ingestTurnAsync(b, "谢谢！", "不客气。", source("nothing"));
    await memory.flush(main);
    expect(await memory.getRevision!(main)).toBe("2");
    expect(writes).toEqual(retain);
  } finally { await server.stop(true); }
});

test("pending confirmations, previous replies and deferred turns stay in the originating session", async () => {
  const prefix = crypto.randomUUID();
  const model = plan({ defer: [1] }, { ignore: [1] }, { ignore: [1] },
    { facts: [claim(1, "排练改到周五了。")], ignore: [2] }, { ignore: [1] });
  const saved: FactWrite[] = [];
  const memory = createMemoryService({ prefix, redis, model, adapter: adapterFor(async (_, rows) => { saved.push(...rows); }) });
  memory.ingestTurnAsync(a, "改到周五吧。", "你说的是哪件事？", { ...source("first"), priorReply: "周四还是周五？" });
  await memory.flush(a);
  memory.ingestTurnAsync(b, "可以呀。", "那订蓝色的？", source("second"));
  await memory.flush(main);
  memory.ingestTurnAsync({ ...main, id: "rotated" }, "行。", "那我去问问。", source("third"));
  await memory.flush(main);
  memory.ingestTurnAsync(a, "我说的是排练。", "要不再约一次？", source("fourth"));
  await memory.flush(b);
  memory.ingestTurnAsync(b, "我再想想。", "可换成红色。", source("fifth"));
  await memory.flush(main);
  expect(model.doGenerateCalls).toHaveLength(5);
  const inputs = model.doGenerateCalls.map(({ prompt }) => {
    const last = prompt.at(-1)!;
    if (last.role !== "user" || last.content[0].type !== "text") throw new Error("Missing input");
    return JSON.parse(originalUserText(last.content[0].text));
  });
  for (const i of [1, 2]) {
    expect(inputs[i].turns).toHaveLength(1);
    expect(inputs[i].previous).toEqual([]);
    expect(JSON.stringify(inputs[i])).not.toMatch(/周五|蓝色/);
  }
  expect(inputs[3].turns[0]).toMatchObject({ previouslyDeferred: true, user: "改到周五吧。", priorReply: "周四还是周五？" });
  expect(inputs[3].turns[1].priorReply).toBe("你说的是哪件事？");
  expect(JSON.stringify(inputs[3])).not.toMatch(/蓝色|约一次/);
  expect(inputs[4].previous).toEqual(["可以呀。"]);
  expect(inputs[4].turns[0].priorReply).toBe("那订蓝色的？");
  expect(JSON.stringify(inputs[4])).not.toMatch(/排练|红色/);
  expect(saved).toHaveLength(1);
  expect(saved[0].source).toMatchObject({ id: "first", sessionId: a.id });
});

test("concurrent writers share one bank lease but keep independent batches and retry plans", async () => {
  const prefix = crypto.randomUUID();
  const bank = memoryKey(prefix, main);
  const root = prefix + ":topics:";
  const key = (session: string) => root + sessionQueueKey(bank, session);
  const model = topicModel();
  const saves: FactWrite[][] = [];
  const errors: unknown[] = [];
  let active = 0, peak = 0, fail = true;
  const make = () => createMemoryService({ prefix, redis, model, topics: { onError: e => errors.push(e) },
    adapter: adapterFor(async (_, rows) => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(20);
      active--;
      saves.push(rows);
      if (rows[0].source.sessionId === a.id && fail) throw new Error("lost response");
    }) });
  const first = make(), second = make();
  first.ingestTurnAsync(a, "我的门牌是三号。", "好。", source("a1"));
  first.ingestTurnAsync(a, "信箱在楼下。", "好。", source("a2"));
  first.ingestTurnAsync(b, "我养了只狗。", "好。", source("b1"));
  await first.flush(main);
  expect(errors).toHaveLength(1);
  expect(model.doGenerateCalls).toHaveLength(2);
  expect(await redis.get(key(a.id) + ":plan")).toBeTruthy();
  expect(await redis.get(key(b.id) + ":plan")).toBeNull();
  expect(await redis.get(root + bank + ":revision")).toBe("1");
  expect(saves.every(rows => new Set(rows.map(r => r.source.sessionId)).size === 1)).toBe(true);
  const initial = saves.find(rows => rows[0].source.sessionId === a.id)!;
  expect(initial).toHaveLength(2);
  fail = false;
  second.ingestTurnAsync(a, "我的门牌是三号。", "好。", source("a1"));
  second.ingestTurnAsync(main, "我周末会搬家。", "好。", source("main"));
  await Promise.all([second.flush(a), first.flush(b)]);
  expect(saves.filter(rows => rows[0].source.sessionId === a.id)).toEqual([initial, initial]);
  expect(model.doGenerateCalls).toHaveLength(3);
  expect(peak).toBe(1);
  expect(await redis.get(key(a.id) + ":plan")).toBeNull();
  expect(await redis.get(root + bank + ":revision")).toBe("3");
  expect(await redis.get(key(b.id) + ":revision")).toBeNull();
  expect(await redis.eval("return redis.call('zcard', KEYS[1])", 1, root + bank + ":sessions")).toBe(0);
});

test("the previous private Side plan replays in place, even after the account cutover", async () => {
  const prefix = crypto.randomUUID();
  const privateBank = legacyMemoryKey(prefix, a);
  const root = prefix + ":topics:";
  const key = root + privateBank;
  const turn: Turn = { id: "old", user: "旧房间的钥匙在书架上。", assistant: "知道了。", sessionId: a.id,
    timestamp: "2026-01-01T00:00:00Z", explicit: false, scopeType: "side" };
  const tag = "topic:" + crypto.randomUUID();
  const topic = { tag, title: "钥匙", scope: "钥匙存放位置" };
  const decision = { candidates: [], ignored: [], deferred: [], groups: [
    { ...topic, facts: [{ text: turn.user, source: turn, entities: [] }] },
  ] };
  const batch = { count: 1, decision, next: { previous: [turn], recent: [tag], deferred: [] } };
  await redis.eval(`redis.call('rpush', KEYS[1], ARGV[1]); redis.call('set', KEYS[2], ARGV[2])
    redis.call('zadd', KEYS[3], 0, ARGV[3]); redis.call('set', KEYS[4], 1, 'EX', 604800); return 1`,
    4, key, key + ":plan", root + "due", key + ":seen:" + turn.id, JSON.stringify(turn), JSON.stringify(batch), privateBank);
  const sent: object[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "PUT") return Response.json({});
    if (path.endsWith("/memories")) {
      sent.push({ bank: path.split("/")[4], item: (await req.json()).items[0] });
      return Response.json({ success: true });
    }
    if (path.endsWith("/tree")) return Response.json({ roots: [] });
    if (path.endsWith("/pages")) return Response.json({ page_id: "old-page" });
    return Response.json({ results: [] });
  } });
  const model = new MockLanguageModelV4();
  const done = Promise.withResolvers<void>();
  const memory = createHindsightMemory({ prefix, baseURL: server.url.origin, redis, model,
    topics: { onDecision: () => done.resolve(), onError: e => done.reject(e) } });
  const stop = memory.startTopicProcessing();
  try {
    memory.ingestTurnAsync(a, turn.user, turn.assistant, source(turn.id));
    await memory.flush(a);
    await done.promise;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ bank: privateBank, item: { tags: [tag], content: turn.user,
      document_id: "turn-old-0-0", metadata: { session_id: a.id, message_id: turn.id } } });
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(await memory.getRevision!(main)).toBe("0");
    expect(await redis.get(key + ":plan")).toBeNull();
    expect(await redis.get(key + ":revision")).toBe("1");
    expect(await memory.recall(a, "钥匙在哪？")).toBe("");
  } finally { stop(); await memory.drain(); await server.stop(true); }
}, 7000);

test("a retry reuses the same flat documents after a failed acknowledgment and a different batch size", async () => {
  const prefix = crypto.randomUUID();
  const model = plan({ facts: [claim(2, "门票已退。"), claim(1, "我家猫叫栗子。"), claim(1, "栗子怕打雷。")],
    communication: [{ ...claim(2, "以后请简短答复。"), style }] });
  const requests: { items: { document_id: string }[] }[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (req.method === "PUT") return Response.json({});
    if (!req.url.endsWith("/memories")) return new Response(null, { status: 503 });
    requests.push(await req.json());
    return Response.json({ success: requests.length > 1 });
  } });
  try {
    const make = (batchSize: number) => createHindsightMemory({ prefix, baseURL: server.url.origin, redis, model,
      topics: { batchSize } });
    const first = make(5), second = make(1);
    first.ingestTurnAsync(main, "我家猫叫栗子，它怕打雷。", "好。", source("one"));
    first.ingestTurnAsync(main, "门票我退了。以后答复短一些。", "好的。", source("two"));
    await first.flush(a);
    expect(await first.getSnapshot(main.userId, "side")).toBe("");
    expect(await first.getRevision!(a)).toBe("0");
    await second.flush(b);
    expect(await second.getSnapshot(main.userId, "side")).toContain("concise");
    expect(await second.getRevision!(b)).toBe("1");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[0].items.map(r => r.document_id)).toEqual([
      "turn-one-fact-0", "turn-one-fact-1", "turn-two-fact-0", "turn-two-fact-1",
    ]);
    expect(model.doGenerateCalls).toHaveLength(1);
  } finally { await server.stop(true); }
});

test("mixed old pages cannot displace the base correction, even at the context limit", async () => {
  const tag = "topic:" + crypto.randomUUID();
  const update = "周六羽毛球集合地点已改到东馆。" + "请从南门入场。".repeat(135);
  let mode = "offline", pageReads = 0;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/recall")) return Response.json({ results: [
      { text: "周六羽毛球晚上七点，最初在西馆。", tags: [tag] }, { text: update },
      { text: "作废", tags: ["withdrawn:old"] },
    ] });
    pageReads++;
    if (mode === "offline") return new Response(null, { status: 503 });
    const page = { id: "page", name: "周六羽毛球", tags: [tag], is_stale: mode === "stale" };
    if (path.endsWith("/tree")) return Response.json({ roots: [page] });
    if (path.endsWith("/search")) return Response.json({ results: [{ ...page, snippet: "西馆" }] });
    if (path.endsWith("/list")) return Response.json({ total: 1, items: [
      { text: "周六羽毛球去西馆。" + "旧".repeat(880), tags: [tag], state: "valid", fact_type: "world" },
    ] });
    return Response.json({ ...page, body: "周六羽毛球去西馆。" + "旧".repeat(480) });
  } });
  try {
    const store = topicBank(server.url.origin, undefined, "one");
    const base = await recallContext(store, "周六羽毛球的时间和地点？");
    expect(base).toContain(update);
    expect(base).toContain("晚上七点");
    expect(base).not.toContain("作废");
    expect(pageReads).toBe(0);
    for (mode of ["offline", "stale", "incomplete"]) {
      const result = await legacyTopicContext(store, "周六羽毛球的时间和地点？");
      expect(pageReads).toBeGreaterThan(0);
      expect(result).toContain(update);
      expect(result).toContain("晚上七点");
      expect(result).not.toContain("作废");
      expect(result.length).toBeLessThanOrEqual(2000);
    }
  } finally { await server.stop(true); }
});

test("a Side correction refreshes a frozen Main on the next turn without importing room messages", async () => {
  const prefix = crypto.randomUUID();
  const initial = "周六去西馆。", changed = "周六改到东馆。";
  const snapshots: string[] = [];
  let current = initial;
  const memory = createMemoryService({ prefix, redis, model: plan({ ignore: [1] }, { facts: [claim(1, changed)] },
    { ignore: [1] }, { ignore: [1] }), adapter: key => ({
    ...adapterFor(async (_, rows) => { current = rows[0].text; })(key),
    async lookup(_query, mode) {
      if (mode === "snapshot") snapshots.push(current);
      return [{ text: current, line: current, topicIds: [], anchors: [], sources: [] }];
    },
  }) });
  const model = new MockLanguageModelV4({ async doStream() { return reply("明白了。"); } });
  const f = await gatewayFixture(model, memory, undefined, 10);
  const chat = async (scope: object, text: string) => {
    expect(await (await f.post("/chat/stream", { scope, text })).text()).toContain("event: done");
    await memory.drain();
    return JSON.stringify(model.doStreamCalls.at(-1)!.prompt);
  };
  try {
    expect(await chat(mainRoom, "好久不见。")).toContain(initial);
    await chat({ scopeType: "side", scopeId: "room" }, "刚收到通知，周六改到东馆。这里叫我小鹿。");
    const prompt = await chat(mainRoom, "周六去哪个馆？");
    expect(prompt).toContain(changed);
    expect(prompt).not.toMatch(/西馆|小鹿/);
    await chat(mainRoom, "好。");
    expect(snapshots).toEqual([initial, changed]);
  } finally { await f.close(); }
}, 10000);

test("an old unplanned Main list splits on rotation and cannot confirm a previous session's proposal", async () => {
  const prefix = crypto.randomUUID();
  const key = prefix + ":topics:" + memoryKey(prefix, main);
  const first: Turn = { id: "m1", user: "给旅行相册取个名字？", assistant: "叫秋日漫游好吗？", sessionId: main.id,
    timestamp: "2026-01-01T00:00:00Z", explicit: false, scopeType: "main" };
  const second: Turn = { ...first, sessionId: "rotated", id: "m2", user: "好的。", assistant: "还需要什么？" };
  await redis.eval("return redis.call('rpush', KEYS[1], ARGV[1], ARGV[2])", 1, key,
    JSON.stringify(first), JSON.stringify(second));
  const model = plan({ ignore: [1] }, { ignore: [1] });
  const saved: FactWrite[] = [];
  const memory = createMemoryService({ prefix, redis, model, adapter: adapterFor(async (_, rows) => { saved.push(...rows); }) });
  await memory.flush(a);
  expect(model.doGenerateCalls).toHaveLength(2);
  expect(JSON.stringify(model.doGenerateCalls[1].prompt)).not.toMatch(/相册|秋日漫游/);
  expect(saved).toHaveLength(0);
  expect(await redis.eval("return redis.call('llen', KEYS[1])", 1, key)).toBe(0);
});

test("online recall reads only bank evidence, including old tags, later corrections, misses and history", async () => {
  const prefix = crypto.randomUUID(), paths: string[] = [];
  const tag = "topic:" + crypto.randomUUID();
  const old = { text: "排练地点是北门。", tags: [tag], mentioned_at: "2026-03-01T09:00:00Z", type: "world" };
  const correction = { text: "排练地点从北门改为南门。", mentioned_at: "2026-03-02T09:00:00Z", type: "world" };
  const historical = { text: "最初在剧院。", tags: ["past:" + tag] };
  const replies = [[old], [old, correction, historical], [old, correction, historical], []];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    paths.push(new URL(req.url).pathname);
    if (!req.url.endsWith("/memories/recall")) return new Response(null, { status: 503 });
    return Response.json({ results: replies.shift() });
  } });
  try {
    const memory = createHindsightMemory({ prefix, redis, model: new MockLanguageModelV4(), baseURL: server.url.origin });
    expect(await memory.recall(a, "排练地点？")).toContain(old.text);
    const context = await memory.recall(b, "排练现在在哪？");
    for (const row of [old, correction]) {
      expect(context).toContain(row.mentioned_at);
      expect(context).toContain(row.text);
    }
    expect(context.indexOf(correction.text)).toBeLessThan(context.indexOf(old.text));
    expect(context).not.toContain(historical.text);
    expect(await memory.recall(main, "排练地点怎么变的？", true)).toContain(historical.text);
    expect(await memory.recall(main, "还有别的吗？")).toBe("");
    expect(paths).toEqual(Array(4).fill("/v1/default/banks/" + memoryKey(prefix, main) + "/memories/recall"));
  } finally { await server.stop(true); }
});
