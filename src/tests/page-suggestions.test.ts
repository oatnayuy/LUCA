import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { asyncTasks } from "../db/schema";
import { createMemoryService } from "../memory/service";
import { memoryKey } from "../memory/scope";
import { createMemoryPages } from "../memory/pages";
import { memoryOrganizer } from "../memory/pages/organizer";
import { available, consume, discover } from "../memory/pages/suggestions";
import { editable, rememberGeneration, setLocked } from "../memory/pages/ownership";
import { pageControls } from "../memory/pages/controls";
import { connection, directory } from "../memory/pages/catalog";
import { add, fixtures, script, fact, mainScope } from "./memoryPagesFixture";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";
import { gatewayFixture, main } from "./gatewayFixture";

const fixture = fixtures();
const proposal = { title: "乐团排练", folder: "兴趣与话题", evidence: [1, 2] };
const suggestions = { suggestions: [proposal, { ...proposal, title: "合奏练习" }] };
const lines = ["乐团每周二排练。", "排练室在三号楼。"];
const rows = () => lines.map((text, i) => ({ ...fact(text, i + 1), type: "world" as const }));

for (const decision of ["整理第一条", "拒绝第一条"]) {
  test("ordinary retain to a scoped choice via chat and the native organizer: " + decision, async () => {
    const p = fixture();
    const primary = new MockLanguageModelV4({ doStream: [
      reply("祝排练顺利！"),
      modelStream(call("page_suggestions", { action: "list" }), finish("tool-calls")),
      modelStream(call("page_suggestions", { action: "manage" }), finish("tool-calls")),
      reply("结果请看收件箱。"),
    ] });
    const items = rows();
    let pages!: ReturnType<typeof createMemoryPages>, memory!: ReturnType<typeof createMemoryService>;
    const f = await gatewayFixture(primary, {
      async getSnapshot() { return ""; }, async recall() { return ""; }, async flush() {},
      ingestTurnAsync(...args) { memory.ingestTurnAsync(...args); },
    }, undefined, 5, { memoryPages: scope => pages(scope) });
    const { redis, db, env: { REDIS_PREFIX: prefix } } = f;
    const config = { db, baseURL: p.options.baseURL, suggestions: true };
    pages = createMemoryPages({ ...config, redis, prefix });
    const real = { userId: f.userId, ...main, id: "" };
    const bank = memoryKey(prefix, real);
    const root = prefix + ":topics:" + bank;
    p.banks.set(bank, []);
    p.state.hits = p.state.rows = p.state.cited = items;
    p.state.body = lines.join("\n");
    const model = script({ limits: [], facts: lines.map(text => ({ text, entities: [], turn: 1 })),
      communication: [], ignore: [], defer: [] }, suggestions, { ...add, required: [1, 2] }, { complete: true, accurate: true });
    memory = createMemoryService({ prefix, redis, model, organizer: config, adapter: () => ({
      async lookup() { return []; }, async searchNotes() { return []; },
      async catalog() { throw Error(); }, async save() { throw Error(); },
      async saveFacts(facts) {
        facts.forEach(({ source }, i) => {
          real.id = source.sessionId;
          items[i].metadata = { message_id: source.id, session_id: source.sessionId };
          items[i].document_id = "turn-" + source.id + "-fact-" + i;
        });
      },
    }) });
    const agent = memoryOrganizer(config, prefix, redis, model, memory.ingestTurnAsync);
    const chat = async (text: string) => expect(await (await f.post("/chat/stream", { scope: main, text })).text()).toContain("event: done");
    try {
      await chat(lines.join(""));
      await memory.flush(real);
      await agent.step(bank);
      expect((await pages(real).list())).toEqual([]);
      expect(JSON.parse((await redis.get(root + ":suggestions"))!).drafts).toHaveLength(1);
      await chat("最近有哪些值得整理的安排？");
      expect(await pages(real).list()).toEqual([]);
      expect(p.calls.filter(c => c.path === "/pages")).toHaveLength(0);
      await chat(decision);
      await agent.step(bank);
      await agent.step(bank);
      const [task] = await db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId));
      const approved = decision.startsWith("整理");
      expect(task.payload.outcome).toBe(approved ? "verified" : "rejected");
      expect((await pages(real).list()).map(x => x.title)).toEqual(approved ? [proposal.title] : []);
      expect(JSON.parse((await redis.get(root + ":suggestions"))!).drafts).toEqual([]);
      expect(p.calls.filter(c => c.path === "/pages")).toHaveLength(approved ? 1 : 0);
    } finally { await f.close(); await p.server.stop(true); }
  });
}

test("suggestion references accumulate, bind the last display, expire and cannot authorize stale writes", async () => {
  const p = fixture();
  const f = await gatewayFixture(new MockLanguageModelV4());
  const { redis, db, env: { REDIS_PREFIX: prefix } } = f;
  const bank = memoryKey(prefix, mainScope), root = prefix + ":topics:" + bank;
  const request = connection(p.options.baseURL, undefined, bank, AbortSignal.timeout(5000));
  p.banks.set(bank, []);
  const data = rows();
  p.state.rows = data;
  const controls = (id: string) => pageControls(db, redis, prefix, bank, id, request);
  try {
    const model = script(suggestions);
    for (const [i, row] of data.entries()) {
      await redis.set(root + ":revision", String(i));
      await discover(redis, root, request, model, AbortSignal.timeout(5000), String(i), [row], [], new Set());
      expect(model.doGenerateCalls).toHaveLength(i);
    }
    const a = controls("a");
    expect((await a.show()).suggestions).toHaveLength(1);
    await a.shown("bad", "1. 山地骑行\n2. 乐团排练");
    expect(await a.resolve("整理第一条", "bad")).toBeUndefined();
    await a.shown("m", "1. 乐团排练。选中后主聊和侧聊共享。");
    expect(await controls("b").resolve("整理第一条", "m")).toBeUndefined();
    expect(await a.resolve("整理第一条", "other")).toBeUndefined();
    expect(await a.resolve("不要整理第一条", "m")).toBeUndefined();
    const cmd = await a.resolve("整理第一条", "m");
    if (!cmd || !("index" in cmd)) throw Error("missing selection");
    expect(await consume(redis, root, request, new Set(), [], { ...cmd, expires: 0 })).toBeUndefined();
    expect(await available(redis, root, request, new Set([data[1].document_id]), [])).toBeUndefined();
    data[1].text = "改到二号楼";
    expect(await consume(redis, root, request, new Set(), [], cmd)).toBeUndefined();
    data[1].text = lines[1];
    await redis.incr(root + ":revision");
    expect(await consume(redis, root, request, new Set(), [], cmd)).toBeUndefined();
    await discover(redis, root, request, script(suggestions), AbortSignal.timeout(5000), "2", data, [], new Set());
    const now = await available(redis, root, request, new Set(), []);
    const reject = { ...cmd, version: now!.version, action: "reject" as const };
    const attempts = await Promise.all([consume(redis, root, request, new Set(), [], reject),
      consume(redis, root, request, new Set(), [], reject)]);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    await discover(redis, root, request, script({ suggestions: [proposal] }), AbortSignal.timeout(5000), "2", data, [], new Set());
    expect(await available(redis, root, request, new Set(), [])).toBeUndefined();
  } finally { await f.close(); await p.server.stop(true); }
});

test("unknown pages and modified bodies cannot be adopted by unlocking a title", async () => {
  const p = fixture(add);
  const { prefix, baseURL, redis } = p.options;
  const bank = memoryKey(prefix, mainScope), root = prefix + ":topics:" + bank;
  const request = connection(baseURL, undefined, bank, AbortSignal.timeout(3000));
  try {
    await p.save();
    const page = (await directory(request)).pages[0];
    expect(await editable(redis, root, request, page)).toBe(false);
    expect(await setLocked(redis, root, request, page, false)).toBe(false);
    await rememberGeneration(redis, root, request, page, p.state.body);
    expect(await setLocked(redis, root, request, page, true)).toBe(true);
    expect(await editable(redis, root, request, page)).toBe(false);
    expect(await setLocked(redis, root, request, page, false)).toBe(true);
    expect(await editable(redis, root, request, page)).toBe(true);
    p.state.body = "手写：保留排练记录。";
    expect(await editable(redis, root, request, page)).toBe(false);
    expect(await setLocked(redis, root, request, page, false)).toBe(false);
  } finally { await p.server.stop(true); }
});
