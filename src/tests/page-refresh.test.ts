import { expect, test } from "bun:test";
import { topicBank } from "../memory/hindsight/store";
import { legacyTopicContext } from "../memory/recall";
import { topicQueue } from "../memory/topicQueue";
import { decideTopics } from "../memory/topics";
import type { Turn } from "../memory/topics";
import { generated, MockLanguageModelV4 } from "./model";
import { testTopicStore } from "./topicFixture";

const redis = testTopicStore();
const topic = (title: string) => ({ id: "topic:" + crypto.randomUUID(), title, scope: title });
const turn = (user: string): Turn => ({ user, id: crypto.randomUUID(), sessionId: "s",
  timestamp: new Date().toISOString(), assistant: "ok", explicit: false });

test("a stale note is replaced by scoped live facts even without Dreaming", async () => {
  const own = topic("场地"), other = topic("另外的场地");
  const page = { id: "p", name: own.title, tags: [own.id], body: "旧正文", is_stale: true };
  let trees = 0, reads = 0, offline = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/recall")) return Response.json({ results: [{ text: "检索依据", tags: [own.id] }] });
    if (path.endsWith("/tree")) { trees++; return Response.json({ roots: [page] }); }
    if (path.endsWith("/search")) return Response.json({ results: [{ ...page, snippet: page.body }] });
    if (path.endsWith("/list")) {
      if (offline) return new Response(null, { status: 503 });
      const row = { tags: [own.id], state: "valid", text: "新安排", fact_type: "world" };
      const items = [row, { ...row, tags: [other.id], text: "外部内容" }, { ...row, state: "invalid", text: "旧值" }];
      return Response.json({ items, total: items.length });
    }
    reads++;
    return Response.json(page);
  } });
  try {
    const api = topicBank(server.url.origin, undefined, "test");
    const text = await legacyTopicContext(api, "安排");
    expect(text).toContain("新安排");
    expect(text).not.toMatch(/旧正文|旧值|外部内容/);
    expect(trees).toBe(1);
    offline = true;
    expect(await legacyTopicContext(api, "安排")).toBe("检索依据");
    expect(reads).toBe(0);
    page.body = "同步后的正文";
    page.is_stale = false;
    expect(await legacyTopicContext(api, "安排")).toContain("同步后的正文");
  } finally { await server.stop(true); }
});

test("a restarted pair of pollers coalesces repeated writes and repairs only the missed refresh", async () => {
  const prefix = crypto.randomUUID(), target = topic("计划"), fresh = topic("约束"), untouched = topic("另一个计划");
  const submitted: string[] = [];
  const nodes = [target, fresh, untouched].map((t, i) => ({ id: "p" + i, mental_model_id: "m" + i,
    tags: [t.id], name: t.title, is_stale: t !== fresh }));
  let busy = true;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/tree")) return Response.json({ roots: nodes });
    if (path.endsWith("/stats")) return Response.json({ pending_operations: 0, pending_consolidation: 0,
      operations_by_status: { processing: busy ? 1 : 0 } });
    if (path.endsWith("/refresh")) {
      submitted.push(path.split("/").at(-2)! + "/" + (await req.json()).mode);
      nodes[0].is_stale = false;
      return Response.json({ operation_id: "accepted" });
    }
    return new Response(null, { status: 404 });
  } });
  const bank = topicBank(server.url.origin, undefined, "b");
  const create = () => topicQueue(redis, prefix, () => ({
    async plan([source]) {
      return { groups: [target, fresh].map(t => ({ ...t, facts: [{ source, text: source.user, entities: [] }] })),
        candidates: [], ignored: [], deferred: [] };
    },
    async save() {},
    reconcile: bank.reconcile,
  }));
  const writer = create(), a = create(), b = create();
  const stop: (() => void)[] = [];
  try {
    for (const msg of ["first", "second"]) {
      writer.enqueue("b", turn(msg));
      await writer.flush("b");
    }
    expect(await bank.reconcile(new Map([[target.id, 0]]))).toBeNull();
    expect(submitted).toEqual([]);
    busy = false;
    stop.push(a.start(), b.start());
    const dirty = () => redis.eval("return redis.call('exists', KEYS[1])", 1, prefix + ":topics:b:dirty");
    const end = Date.now() + 7500;
    while (await dirty() && Date.now() < end) await Bun.sleep(50);
    expect(submitted).toEqual(["m0/full"]);
    expect(await dirty()).toBe(0);
    nodes[0].is_stale = true;
    expect(await bank.reconcile(new Map([[target.id, 2]]))).toEqual([]);
    expect(submitted).toHaveLength(1);
  } finally {
    stop.forEach(fn => fn());
    await Promise.all([a.drain(), b.drain()]);
    await server.stop(true);
  }
}, 9000);

test("a clarification must still account for the previously deferred source", async () => {
  const turns = [turn("有一个时间改了"), turn("我说的是研讨会，改到周六")];
  const result = { communication: [], defer: [], groups: [{ target: 0, title: "研讨会", scope: "研讨会",
    facts: [{ turn: 2, text: turns[1].user, entities: [] }] }] };
  const model = new MockLanguageModelV4({ doGenerate: [[], [1]].map(ignore =>
    generated({ type: "text", text: JSON.stringify({ ...result, ignore }) })) });
  await expect(decideTopics(model, turns, [], [], 1)).rejects.toThrow("Incomplete topic assignment");
  const plan = await decideTopics(model, turns, [], [], 1);
  expect(plan.ignored).toEqual([turns[0].id]);
  expect(plan.groups[0].facts[0].source.id).toBe(turns[1].id);
  expect(JSON.stringify(model.doGenerateCalls[0].prompt).match(/previouslyDeferred/g)).toHaveLength(1);
});
