import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { asyncTasks } from "../db/schema";
import { finishTask } from "../db/tasks";
import { createMemoryService } from "../memory/service";
import { rememberGeneration } from "../memory/pages/ownership";
import { connection, directory } from "../memory/pages/catalog";
import { memoryOrganizer } from "../memory/pages/organizer";
import { memoryKey } from "../memory/scope";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { add, fixtures, script, select, fact } from "./memoryPagesFixture";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";

const fixture = fixtures();

test("gateway stages the server's request, discards blocked output, and keeps ordinary ingestion independent", async () => {
  const pages = fixture(add, add);
  const organize = () => modelStream(call("request_memory", { goal: "organize" }), finish("tool-calls"));
  const primary = new MockLanguageModelV4({ doStream: [
    reply("收到"), organize(), reply("blocked"), organize(), reply("我会整理出行安排。"),
  ] });
  const stored: string[] = [];
  const f = await gatewayFixture(primary, {
    async getSnapshot() { return ""; }, async recall() { return ""; },
    ingestTurnAsync(_, user) { stored.push(user); }, async flush() { stored.push("flush"); },
  }, { input: () => true, output: text => text !== "blocked" }, 10, { memoryPages: pages.pages });
  try {
    const submit = (text: string) => f.post("/chat/stream", { scope: main, text });
    expect(await (await submit("我明天出行。")).text()).toContain("event: done");
    expect(pages.calls).toHaveLength(0);
    expect(await (await submit("请把行程做成专题页。")).text()).toContain("event: interrupted");
    expect(pages.banks.size).toBe(0);
    const text = "请把出行安排整理成一个专题页。";
    const stream = sse(await submit(text));
    const { sessionId, generationId } = (await stream.next("ready")).data;
    expect((await stream.next("done")).data.memory).toEqual({ id: generationId, status: "accepted" });
    await stream.close();
    expect(stored).toEqual(["我明天出行。", text]);
    expect(pages.calls).toEqual([]);
    expect(pages.model.doGenerateCalls).toHaveLength(0);
    const tasks = await f.db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId));
    expect(tasks).toMatchObject([{ id: generationId, status: "running", sourceSessionId: sessionId,
      payload: { goal: "organize", prefix: f.env.REDIS_PREFIX } }]);
    expect(await finishTask(f.db, tasks[0], { status: "cancelled" })).toBe(false);
    expect(primary.doStreamCalls[0].tools?.map(t => t.name)).not.toContain("remember_memory");
    expect((await f.rows(sessionId)).filter(r => r.role === "tool").at(-1)?.content).toContain("pending_after_turn");
  } finally {
    await f.close();
    await pages.server.stop(true);
  }
});

const ignore = { limits: [], facts: [], communication: [], ignore: [1], defer: [] };
const verified = { accurate: true, complete: true };
const claim = "园艺课改到三楼，带两副手套。";
const update = { ...ignore, ignore: [], facts: [{ text: claim, entities: [], turn: 1 }] };

async function setup(goal: "organize" | "append" | "remember", fresh = false, lost = false) {
  const pages = fixture(add);
  const primary = new MockLanguageModelV4({ doStream: [
    modelStream(call("request_memory", { goal }), finish("tool-calls")), reply("请查看后续结果。"),
  ] });
  const received: Parameters<ReturnType<typeof createMemoryService>["ingestTurnAsync"]>[] = [];
  const f = await gatewayFixture(primary, {
    async getSnapshot() { return ""; }, async recall() { return ""; },
    ingestTurnAsync(...args) { received.push(args); }, async flush() {},
  }, undefined, 5, { memoryPages: pages.pages });
  const prefix = f.env.REDIS_PREFIX;
  const user = (fresh ? claim : "") + (goal === "append" ? "补进原来的笔记。" : "把园艺课安排单独存成一份笔记。");
  const channel = sse(await f.post("/chat/stream", { scope: main, text: user }));
  const { sessionId, generationId } = (await channel.next("ready")).data;
  const terminal = (await channel.next("done")).data;
  await channel.close();
  const scope = { ...main, id: sessionId, userId: f.userId };
  const bank = memoryKey(prefix, scope);
  pages.banks.set(bank, []);
  const config = { db: f.db, baseURL: pages.options.baseURL };
  const model = script(fresh ? update : ignore);
  let writes = 0;
  const memory = createMemoryService({ prefix, redis: f.redis, model, organizer: config, adapter: () => ({
    async lookup() { return []; }, async searchNotes() { return []; },
    async catalog() { throw new Error("Unexpected catalog"); }, async save() { throw new Error("Unexpected topic"); },
    async saveFacts(rows) {
      writes++;
      expect(rows).toMatchObject([{ text: claim, source: { id: generationId, sessionId } }]);
    },
  }) });
  const agent = (...answers: object[]) => memoryOrganizer(config, prefix, f.redis, script(...answers), memory.ingestTurnAsync);
  if (lost) {
    await f.db.update(asyncTasks).set({ updatedAt: new Date(0) }).where(eq(asyncTasks.id, generationId));
    await agent().recover();
  } else memory.ingestTurnAsync(...received[0]);
  await memory.flush(scope);
  return { pages, f, bank, generationId, scope, user, agent, terminal, writes: () => writes, model, memory,
    async inbox() { return (await (await f.get("/inbox")).json()).events; },
    async task() { return (await f.db.select().from(asyncTasks).where(eq(asyncTasks.id, generationId)))[0]; },
    async close() { await f.close(); await pages.server.stop(true); },
  };
}

test("lost enqueue recovers from PG, no new fact still creates once, dropped receipt checks the actual page", async () => {
  const t = await setup("organize", false, true);
  try {
    t.pages.state.afterInsert = 503;
    const planner = script(add, verified);
    const worker = memoryOrganizer({ db: t.f.db, baseURL: t.pages.options.baseURL },
      t.f.env.REDIS_PREFIX, t.f.redis, planner, t.memory.ingestTurnAsync);
    await Promise.all([worker.step(t.bank), worker.step(t.bank)]);
    expect(JSON.stringify(planner.doGenerateCalls[0].prompt)).toContain(t.user);
    expect(t.pages.first().flatMap(f => f.children).map(p => p.name)).toEqual([add.title]);
    expect((await t.task()).status).toBe("running");
    expect(await t.inbox()).toEqual([]);
    await worker.step(t.bank);
    await worker.step(t.bank);
    expect(t.writes()).toBe(0);
    expect(t.pages.calls.filter(c => c.path === "/pages")).toHaveLength(1);
    expect((await t.task()).payload).toMatchObject({ outcome: "verified", documents: [] });
    expect(await t.inbox()).toMatchObject([{ id: t.generationId, status: "completed", sourceSessionId: t.scope.id }]);
    expect(await (await t.f.get("/inbox", await t.f.headersFor(crypto.randomUUID()))).json()).toMatchObject({ events: [] });
  } finally { await t.close(); }
});

test("a page write failure does not lose the accepted turn, resubmit a mutation or change chat success", async () => {
  const t = await setup("organize");
  try {
    t.pages.state.fail = "/pages";
    const worker = t.agent(add);
    for (let i = 0; i < 17; i++) await worker.step(t.bank);
    expect(t.terminal.status).toBe("done");
    expect(t.model.doGenerateCalls).toHaveLength(1);
    expect(t.pages.calls.filter(c => c.path === "/pages")).toHaveLength(1);
    expect(t.pages.first().flatMap(f => f.children)).toEqual([]);
    expect((await t.task()).payload.outcome).toBe("unknown");
    expect(await t.inbox()).toHaveLength(1);
  } finally { await t.close(); }
});

test("append without an original delivers a clarification and preserves the new fact without creating", async () => {
  const t = await setup("append", true);
  try {
    await t.agent(add).step(t.bank);
    expect((await t.task()).payload.outcome).toBe("missing");
    expect((await t.inbox())[0].resultSummary).toContain("已保存本轮事实。没有找到原笔记");
    expect(t.pages.calls.map(c => c.method)).toEqual(["GET"]);
    expect(t.writes()).toBe(1);
  } finally { await t.close(); }
});

for (const outcome of ["failed", "verified", "unknown", "omission"] as const) {
  test("append waits for source, resumes by native operation and reports " + outcome, async () => {
    const t = await setup("append", true);
    try {
      const { pages, bank } = t;
      const { page } = await (await pages.pages(t.scope, pages.model, t.f.env.REDIS_PREFIX).prepare("园艺课"))!();
      // This test exercises a LUCA-created, previously verified generation.
      // prepare() bypasses the worker, so seed its ownership receipt too.
      const req = connection(pages.options.baseURL, undefined, bank, AbortSignal.timeout(3000));
      await rememberGeneration(t.f.redis, t.f.env.REDIS_PREFIX + ":topics:" + bank, req,
        (await directory(req)).pages[0], pages.state.body);
      const worker = t.agent({ ...select(page.pageId), required: [2], unaffected: [], excluded: [] });
      await worker.step(bank);
      expect(pages.calls.some(c => c.path.endsWith("/refresh"))).toBe(false);
      const row = { ...fact(claim, 2), metadata: { message_id: t.generationId, session_id: t.scope.id },
        document_id: "turn-" + t.generationId + "-fact-0" };
      pages.state.hits.push(row);
      pages.state.rows.push(row);
      await worker.step(bank);
      pages.state.operation = "processing";
      await t.agent().step(bank);
      expect(await t.inbox()).toEqual([]);
      expect((await t.task()).resultSummary).toContain("生成中");
      pages.state.operation = outcome === "failed" ? "failed" : "completed";
      if (outcome !== "unknown") pages.state.cited.push(row);
      if (outcome === "verified") pages.state.body = "- " + claim;
      await t.agent({ accurate: true, complete: outcome !== "omission" }).step(bank);
      expect((await t.task()).payload).toMatchObject({ page: page.pageId, operation: "explicit",
        outcome: outcome === "omission" ? "unknown" : outcome });
      expect(await t.inbox()).toHaveLength(1);
      expect(t.writes()).toBe(1);
      expect(pages.calls.filter(c => c.path.endsWith("/refresh"))).toHaveLength(1);
      expect(pages.calls.filter(c => c.path === "/pages")).toHaveLength(1);
    } finally { await t.close(); }
  });
}

test("temporary or unrelated statements cannot create even if the planner says create", async () => {
  const { pageJobs } = await import("../memory/pages/organizer");
  const { selectPage } = await import("../memory/pages/selection");
  const t = { id: "msg", timestamp: new Date().toISOString(), sessionId: "s",
    user: "就临时帮忙理一下，不用保存。", assistant: "", explicit: false };
  const decision = { facts: [{ source: t, text: claim, entities: [] }], groups: [], ignored: [], deferred: [], candidates: [] };
  expect(pageJobs([{ ...t, noPage: true, goal: "organize" }], decision)).toEqual([]);
  expect(pageJobs([t], { ...decision, facts: [] })).toEqual([]);
  const row = { ...fact(claim, 1), type: "world" as const };
  const pages = [{ ...add, pageId: "old", modelId: "backend", stale: false, failed: false }];
  for (const [goal, expected] of [[undefined, "unrelated"], ["remember", "unrelated"], ["append", "missing"]] as const) {
    expect(await selectPage(script({ ...add, unaffected: [], excluded: [] }), AbortSignal.timeout(1000), t.user, goal, pages, [row], [row.document_id]))
      .toEqual({ outcome: expected });
  }
  expect(await selectPage(script({ action: "clarify", pageId: null, folder: null, title: null, required: [] }),
    AbortSignal.timeout(1000), "更新那份课表。", "append", [...pages, { ...pages[0], pageId: "two" }], [row], []))
    .toEqual({ outcome: "clarify" });
  expect(await selectPage(script(), AbortSignal.timeout(1000), "整理课表", "organize",
    Array(65).fill(pages[0]), [row], [])).toEqual({ outcome: "incomplete" });
});

test("an explicit fact request completes once without granting page creation", async () => {
  const t = await setup("remember", true);
  try {
    await t.agent(add).step(t.bank);
    await t.agent(add).step(t.bank);
    expect(await t.inbox()).toMatchObject([{ resultSummary: "已保存本轮事实。" }]);
    expect(t.pages.first()).toEqual([]);
    expect(t.writes()).toBe(1);
  } finally { await t.close(); }
});

for (const scenario of ["recover", "citation omitted", "wrong history", "wrong operation", "external edit", "locked", "rejected twice"]) {
  test("rejected refresh needs a proven, unchanged generation and new evidence: " + scenario, async () => {
    const t = await setup("append", true);
    try {
      const { pages, bank, f } = t;
      const { state } = pages;
      await (await pages.pages(t.scope, pages.model, f.env.REDIS_PREFIX).prepare("园艺课"))!();
      const req = connection(pages.options.baseURL, undefined, bank, AbortSignal.timeout(5000));
      const page = (await directory(req)).pages[0];
      const root = f.env.REDIS_PREFIX + ":topics:" + bank;
      const managed = root + ":managed:" + page.pageId;
      await rememberGeneration(f.redis, root, req, page, state.body);
      const plan = (n: number) => ({ ...select(page.pageId), action: "refresh", required: [n], unaffected: [], excluded: [] });
      function record(id: string, text: string, n: number) {
        const row = { ...fact(text, n), metadata: { message_id: id, session_id: t.scope.id }, document_id: "turn-" + id + "-fact-0",
          mentioned_at: "2026-01-01T00:00:0" + n + ".000Z" };
        state.hits.push(row);
        state.rows.push(row);
        if (n === 2) state.cited.push(row);
        return row;
      }
      function write(body: string, second: number) {
        state.refreshed = "2026-01-01T00:00:0" + second + ".500Z";
        state.history = [{ previous_content: state.body, changed_at: state.refreshed }];
        state.body = body;
        state.write = { operation_type: "refresh_mental_model", mental_model_id: page.modelId,
          started_at: "2026-01-01T00:00:0" + second + ".000Z", completed_at: state.refreshed,
          result_metadata: { name: page.title, outcome: "content_written", content_len: body.length,
            mental_model_id: scenario === "wrong operation" ? "other" : page.modelId } };
      }
      record(t.generationId, claim, 2);
      await t.agent(plan(2)).step(bank);
      write("- 仍然在北门集合。", 2);
      if (scenario === "citation omitted") state.cited.pop();
      if (scenario === "wrong history") state.history![0].previous_content = "手改过";
      await t.agent({ accurate: false, complete: false }).step(bank);
      expect((await t.task()).payload.outcome).toBe("unknown");
      const pending = !scenario.startsWith("wrong");
      expect((await f.redis.get(managed))?.startsWith("pending:")).toBe(pending);
      const { createMemoryPages } = await import("../memory/pages");
      const reader = createMemoryPages({ ...pages.options, redis: f.redis, prefix: f.env.REDIS_PREFIX })(t.scope);
      expect((await reader.read(page.pageId)).status).toBe("facts");
      if (scenario === "external edit") state.body = "我自己写的内容";
      if (scenario === "locked") {
        const { setLocked } = await import("../memory/pages/ownership");
        expect(await setLocked(f.redis, root, req, page, true)).toBe(true);
      }
      const id = crypto.randomUUID();
      const next = record(id, "园艺课最后定在四楼。", 3);
      const task = JSON.stringify({ id, sessionId: t.scope.id, user: next.text, documents: [next.document_id], attempts: 0, deferred: false });
      await f.redis.rpush(root + ":pages", task, task);
      await t.agent(plan(3)).step(bank);
      const success = scenario === "recover" || scenario === "citation omitted";
      const shouldWrite = success || scenario === "rejected twice";
      if (shouldWrite) {
        state.cited = [...state.rows];
        write(success ? next.text : "还是北门。", 3);
        await t.agent({ accurate: success, complete: true }).step(bank);
      }
      await t.agent(plan(3)).step(bank);
      expect(await f.redis.llen(root + ":pages")).toBe(0);
      expect(pages.calls.filter(c => c.path.endsWith("/refresh")).map(c => c.data))
        .toEqual(shouldWrite ? [{ mode: "full" }, { mode: "full" }] : [{ mode: "full" }]);
      expect(pages.calls.filter(c => c.path === "/pages")).toHaveLength(1);
      expect((await reader.read(page.pageId)).status).toBe(success ? "page" : "facts");
      if (scenario === "rejected twice") expect((await f.redis.get(managed))?.startsWith("pending:")).toBe(true);
    } finally { await t.close(); }
  });
}
