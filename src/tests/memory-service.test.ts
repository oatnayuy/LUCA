import { expect, test } from "bun:test";
import { legacyMemoryKey, memoryKey, replyStyleKey } from "../memory/scope";
import { createMemoryService } from "../memory/service";
import type { FactWrite, MemoryAdapter, MemoryStore, TopicWrite } from "../memory/store";
import { testTopicStore, topicModel } from "./topicFixture";

const main = { userId: "owner", scopeType: "main", id: "main" } as const;
const side = { ...main, scopeType: "side", id: "room" } as const;
const redis = testTopicStore();
const profile = '{"tone":"formal","detail":"concise","formatting":"bullets"}';

function service(prefix: string, adapter: MemoryAdapter) {
  return createMemoryService({ prefix, adapter, model: topicModel(),
    redis: { ...redis, get: async () => profile } });
}

function store(overrides: Partial<MemoryStore>): MemoryStore {
  return {
    async catalog() { return { topics: [], search: async () => [] }; },
    async saveFacts() {}, async save() {}, async lookup() { return []; }, async searchNotes() { return []; },
    ...overrides,
  };
}

test("memory policy binds each lookup to a single partition and never opens storage for a Side snapshot", async () => {
  const prefix = crypto.randomUUID();
  const calls: string[] = [];
  const memory = service(prefix, partition => {
    calls.push(partition);
    return store({
      async lookup(query, mode) {
        if (query === "unavailable") throw new Error("Offline");
        return [{ text: "fresh", line: mode, topicIds: ["one"], sources: [], anchors: [] }];
      },
      async searchNotes() {
        return [{ title: "A", snippet: "", async read() {
          return { topicId: "wrong", title: "B", body: "unrelated" };
        } }];
      },
    });
  });
  expect(await memory.getSnapshot(main.userId, "side")).toBe(profile);
  expect(calls).toEqual([]);
  expect(await memory.getSnapshot(main.userId, "main")).toBe("snapshot");
  expect(await memory.recall({ ...main, id: "rotated" }, "test")).toBe("recall");
  expect(await memory.recall(side, "test")).toBe("recall");
  expect(await memory.recall({ ...side, id: "another" }, "unavailable")).toBe("");
  expect(calls[0]).toBe(calls[1]);
  expect(new Set(calls).size).toBe(1);
  await memory.recall({ ...side, userId: "someone else" }, "test");
  expect(new Set(calls).size).toBe(2);
});

test("snapshot writers distinguish an unavailable store from a successful empty result", async () => {
  const failure = service("offline", () => store({ async lookup() { throw new Error("offline"); } }));
  expect(await failure.getSnapshot("user", "main")).toBe("");
  await expect(failure.getSnapshot("user", "main", { throwOnError: true })).rejects.toThrow("offline");
  const empty = service("empty", () => store({}));
  expect(await empty.getSnapshot("user", "main", { throwOnError: true })).toBe("");
});

test("a plain store receives only extracted facts and provenance, not original conversations or model decisions", async () => {
  const prefix = crypto.randomUUID();
  const writes: FactWrite[][] = [];
  const partitions: string[] = [];
  const memory = service(prefix, key => store({
    async catalog() { throw new Error("No page index"); },
    async save() { throw new Error("Unexpected grouped write"); },
    async saveFacts(facts) { partitions.push(key); writes.push(facts); },
  }));
  memory.ingestTurnAsync(side, "one", "unaccepted proposal", { messageId: "m1", explicit: false });
  memory.ingestTurnAsync(side, "two", "second response", { messageId: "m2", explicit: false });
  await memory.flush(side);
  await memory.drain();
  expect(partitions).toEqual([memoryKey(prefix, side)]);
  const facts = writes[0];
  expect(facts).toHaveLength(2);
  expect(facts.map(f => f.text)).toEqual(["one", "two"]);
  expect(facts.map(f => f.source.id)).toEqual(["m1", "m2"]);
  for (const { source, ...fields } of facts) {
    expect(Object.keys(fields).sort()).toEqual(["entities", "text"]);
    expect(Object.keys(source).sort()).toEqual(["id", "sessionId", "timestamp"]);
    expect(source.sessionId).toBe(side.id);
  }
});

test("a pending old-format write resumes with the original identity and does not invoke topic planning", async () => {
  const prefix = crypto.randomUUID();
  const key = prefix + ":topics:" + memoryKey(prefix, main);
  const source = { id: "old", sessionId: main.id, user: "before", assistant: "reply",
    timestamp: new Date().toISOString(), explicit: false };
  const topic = { tag: "topic:" + crypto.randomUUID(), title: "Existing", scope: "Existing matter" };
  const decision = { candidates: [{ ...topic, pageId: "old-page" }], groups: [
    { ...topic, facts: [{ text: "before", entities: [], source }] },
  ], ignored: [], deferred: [] };
  const next = { previous: [source], recent: [topic.tag], deferred: [] };
  await redis.eval("redis.call('rpush', KEYS[1], ARGV[1]); redis.call('set', KEYS[2], ARGV[2]); return 1",
    2, key, key + ":plan", JSON.stringify(source), JSON.stringify({ count: 1, decision, next }));
  let plans = 0;
  const writes: TopicWrite[][] = [];
  const memory = service(prefix, () => store({
    async catalog() { plans++; throw new Error("unexpected planning"); },
    async save(groups) { writes.push(groups); },
  }));
  await memory.flush(main);
  await memory.flush(main);
  expect(plans).toBe(0);
  expect(writes).toHaveLength(1);
  expect(writes[0][0].id).toBe(topic.tag);
  expect(writes[0][0].facts[0].source.id).toBe(source.id);
});

test("one extraction per batch projects only Main communication changes, in order, without reading legacy state", async () => {
  const prefix = crypto.randomUUID();
  const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify([main.userId])).digest("hex");
  await redis.set(prefix + ":hindsight:profile:" + hash, profile);
  const model = topicModel((_, user) => {
    if (user === "ordinary") return;
    const tone = user === "initial" ? "formal" : null;
    const detail = user === "initial" || user === "side override" ? "detailed" : user === "correction" ? "concise" : null;
    return { tone, detail, formatting: user === "lists" ? "bullets" : null };
  });
  const memory = createMemoryService({ prefix, redis, model, adapter: () => store({}) });
  const read = () => memory.getSnapshot(main.userId, "side");
  expect(await read()).toBe("");
  for (const text of ["initial", "correction", "lists"]) memory.ingestTurnAsync(main, text, "reply");
  await memory.flush(main);
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(await read()).toBe(profile);
  memory.ingestTurnAsync(side, "side override", "reply");
  await memory.flush(side);
  expect(await read()).toBe(profile);
  expect(await redis.get(prefix + ":topics:" + legacyMemoryKey(prefix, side) + ":reply-style")).toBeNull();
  memory.ingestTurnAsync(main, "ordinary", "reply");
  await memory.drain();
  expect(model.doGenerateCalls).toHaveLength(3);
  expect(await redis.get(replyStyleKey(prefix, main.userId))).toBe(profile);
  expect(await memory.getSnapshot("another-owner", "side")).toBe("");
});

test("losing the topic lease before commit never publishes a stale style", async () => {
  const prefix = crypto.randomUUID();
  const model = topicModel(() => JSON.parse(profile));
  const partition = memoryKey(prefix, main);
  const memory = createMemoryService({ prefix, redis, model, adapter: () => store({
    async saveFacts() {
      await redis.set(prefix + ":topics:" + partition + ":lock", "replacement", "EX", 30);
    },
  }) });
  memory.ingestTurnAsync(main, "use bullets", "reply");
  await memory.flush(main);
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(await memory.getSnapshot(main.userId, "side")).toBe("");
});
