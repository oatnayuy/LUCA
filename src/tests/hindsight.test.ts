import { testTopicStore, pageRoutes, topicModel } from "./topicFixture";
import { expect, test } from "bun:test";
import { createHindsightAdapter, createHindsightMemory, hindsightBank } from "../memory/hindsight";
import { renderRecall } from "../memory/hindsight/evidence";
import { MockLanguageModelV4 } from "./model";

const topicStore = testTopicStore();

const main = { userId: "a", id: "main", scopeType: "main" } as const;
const side = { ...main, id: "room", scopeType: "side" } as const;
const other = { ...side, id: "other", userId: "b" };

test("Hindsight resolves ownership server-side and never fetches Main for a Side snapshot", async () => {
  const prefix = "test";
  const bank = hindsightBank(prefix, main);
  expect(hindsightBank(prefix, { ...main, id: "rotated" })).toBe(bank);
  expect(hindsightBank(prefix, side)).toBe(bank);
  expect(hindsightBank(prefix, { ...side, id: "room2" })).toBe(bank);
  expect(new Set([bank, hindsightBank(prefix, other), hindsightBank("else", main)]).size).toBe(3);
  let profile = '{"tone":"formal","detail":"concise","formatting":"bullets"}';
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    paths.push(path);
    if (path.includes(hindsightBank(prefix, other))) return new Response("", { status: 503 });
    const text = path.includes(bank) ? "private" : "local";
    return Response.json({ results: [{ text: text + "x".repeat(3000) }] });
  } });
  try {
    const memory = createHindsightMemory({ baseURL: server.url.origin, prefix, model: new MockLanguageModelV4(),
      redis: { ...topicStore, get: async () => profile } });
    expect(await memory.getSnapshot("a", "side")).toBe(profile);
    profile = '{"tone":"formal","detail":"concise","formatting":"bullets","secret":"private"}';
    expect(await memory.getSnapshot("a", "side")).toBe("");
    expect(paths.length).toBe(0);
    expect((await memory.recall(side, "private")).startsWith("private")).toBe(true);
    expect(await memory.recall(other, "local")).toBe("");
    expect(paths[0]).toContain(bank);
    expect(paths[1]).not.toContain(bank);
    expect((await memory.getSnapshot("a", "main")).startsWith("private")).toBe(true);
    expect((await memory.recall(main, "private")).length).toBe(2000);
  } finally { await server.stop(true); }
});

test("Hindsight writes ordered turns only once and flush never replays compacted history", async () => {
  const turns: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const page = pageRoutes(request);
    if (page) return page;
    const data = await request.json();
    expect(new URL(request.url).pathname).toBe("/v1/default/banks/" + hindsightBank("fixture", side) + "/memories");
    if (!turns.length) await Bun.sleep(20);
    turns.push(...data.items.map((item: { content: string }) => item.content));
    return Response.json({ success: true });
  } });
  try {
    const memory = createHindsightMemory({ baseURL: server.url.origin, prefix: "fixture",
      model: topicModel(), redis: { ...topicStore, get: async () => null } });
    memory.ingestTurnAsync(side, "first", "yes");
    memory.ingestTurnAsync(side, "second", "ok");
    await memory.flush(side);
    await memory.drain();
    expect(turns).toEqual(["first", "second"]);
  } finally { await server.stop(true); }
  const offline = createHindsightMemory({ baseURL: "http://127.0.0.1:1", prefix: "fixture",
    model: new MockLanguageModelV4(), redis: { ...topicStore, get: async () => null } });
  expect(await offline.getSnapshot("a", "main")).toBe("");
  expect(await offline.recall(side, "hello")).toBe("");
});

test("recall binds a shared name to its specific alias using only sources of matching observations", () => {
  const data = {
    results: [
      { type: "observation", text: "路遥是同事", entities: ["路遥", "青枣"], source_fact_ids: ["a", "missing"] },
      { type: "observation", text: "路遥是邻居", entities: ["路遥", "燕麦"], source_fact_ids: ["b"] },
      { type: "observation", text: "路遥来到排练室", entities: ["路遥", "青枣"], source_fact_ids: ["a"] },
    ],
    source_facts: {
      a: { text: "绰号青枣的路遥是我的同事" },
      b: { text: "另一位路遥叫燕麦，是我的邻居" },
      other: { text: "青枣路遥的无关信息" },
    },
  };
  const result = renderRecall("绰号青枣的路遥和我什么关系？", data);
  expect(result.startsWith(data.source_facts.a.text)).toBe(true);
  expect(result.split(data.source_facts.a.text)).toHaveLength(2);
  expect(result).not.toContain("燕麦");
  expect(result).not.toContain("无关信息");
  expect(renderRecall("路遥和我什么关系？", data)).not.toContain("青枣");
  expect(renderRecall("青枣路遥", { results: data.results })).toContain("路遥是同事");
  expect(renderRecall("青枣路遥", { ...data, results: [] })).toBe("");
});

test("fresh facts are available before observation consolidation and linked context stays bounded", () => {
  const raw = { type: "world", text: "最新地址是月亮湾", entities: ["月亮湾", "月亮"], source_fact_ids: ["x"] };
  const data = { results: [raw], source_facts: { x: { text: "月亮湾旧地址" } } };
  expect(renderRecall("月亮湾", data)).toBe("world 最新地址是月亮湾");
  expect(renderRecall("月亮湾", { ...data, results: [{ ...raw, type: "observation" }] })).not.toContain("旧地址");
  expect(renderRecall("地址", { results: [raw, { text: "a".repeat(2400) }] })).toHaveLength(2000);
});

test("only an explicit missing bank counts as an empty snapshot on HTTP 404", async () => {
  const bank = hindsightBank("test", main);
  let detail = `Bank '${bank}' not found`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({ detail }, { status: 404 }) });
  try {
    const memory = createHindsightMemory({ prefix: "test", baseURL: server.url.origin,
      model: new MockLanguageModelV4(), redis: { ...topicStore, get: async () => null } });
    const read = () => memory.getSnapshot(main.userId, "main", { throwOnError: true });
    expect(await read()).toBe("");
    detail = "Not Found";
    await expect(read()).rejects.toThrow("HTTP 404");
  } finally { await server.stop(true); }
});

test("only explicit recall requests sources and retains the caller's bank for fresh and consolidated facts", async () => {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push({ path: new URL(req.url).pathname, body: await req.json() });
    return Response.json({
      results: [
        { type: "observation", text: "林夏已离职", entities: ["林夏", "冬青"], source_fact_ids: ["proof"] },
        { type: "world", text: "刚改到晚七点" },
      ],
      source_facts: { proof: { text: "冬青林夏是我的前同事" } },
    });
  } });
  try {
    const memory = createHindsightMemory({ prefix: "test", baseURL: server.url.origin,
      model: new MockLanguageModelV4(), redis: { ...topicStore, get: async () => null } });
    for (const scope of [main, side]) {
      const reply = await memory.recall(scope, "冬青林夏和我是什么关系");
      expect(reply).toContain("前同事");
      expect(reply).toContain("刚改到晚七点");
      const { body, path } = requests.at(-1)!;
      expect(path).toBe("/v1/default/banks/" + hindsightBank("test", scope) + "/memories/recall");
      expect(body).toMatchObject({ budget: "mid", max_tokens: 4096, prefer_observations: true,
        include: { source_facts: { max_tokens: 2400, max_tokens_per_observation: 300 } } });
      expect(body.types).toBeUndefined();
    }
    expect(await memory.getSnapshot("a", "main")).not.toContain("前同事");
    expect(requests.at(-1)!.body.include).toBeUndefined();
    expect(requests.at(-1)!.body.budget).toBe("low");
    expect(requests.at(-1)!.body.max_tokens).toBe(900);
    expect(await memory.getSnapshot("a", "side")).toBe("");
    expect(requests).toHaveLength(3);
  } finally { await server.stop(true); }
});

test("the adapter translates only known page matches into stable topic identifiers", async () => {
  const id = "topic:" + crypto.randomUUID();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (request.method === "PUT") return Response.json({});
    if (request.url.includes("/pages/tree")) return Response.json({ roots: [
      { id: "page-1", name: "One", tags: [id] },
      { id: "page-2", name: "Other", tags: [id, "extra"] },
    ] });
    return Response.json({ results: ["page-2", "page-1", "unknown"].map(id => ({ id, name: id, snippet: "" })) });
  } });
  try {
    const store = createHindsightAdapter({ baseURL: server.url.origin })("test");
    const catalog = await store.catalog();
    expect(catalog.topics).toEqual([{ id, title: "One", scope: "" }]);
    expect(await catalog.search("query")).toEqual([id]);
  } finally { await server.stop(true); }
});
