import { generateText } from "ai";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { asyncTasks, memoryMasks, messages, sessions } from "../db/schema";
import { dreamWorker } from "../memory/pages/dream";
import { admissions } from "../memory/pages/admission";
import { connection, create, directory, initialize } from "../memory/pages/catalog";
import { createMemoryPages } from "../memory/pages";
import { memoryOrganizer } from "../memory/pages/organizer";
import { rememberGeneration, setLocked } from "../memory/pages/ownership";
import { discover } from "../memory/pages/suggestions";
import { registerMemory } from "../memory/requests";
import { memoryKey } from "../memory/scope";
import { createMemoryService } from "../memory/service";
import { gatewayFixture } from "./gatewayFixture";
import { fact, fixtures, script, select } from "./memoryPagesFixture";
import { generated, MockLanguageModelV4 } from "./model";

const fixture = fixtures();
const folder = "目标与计划";
const proposal = { title: "春季市集", folder, evidence: [1, 2], pages: [] as number[], kind: "create", replaces: 0 };
const result = { obsolete: [], suggestions: [proposal] };
const lines = ["春季市集周六搭展台。", "春季市集要预订电源。"];

async function setup(model = script(result)) {
  const p = fixture();
  p.state.reflect = async prompt => ({ findings: [], ...JSON.parse((await generateText({ model, prompt, maxRetries: 0 })).text) });
  const f = await gatewayFixture(new MockLanguageModelV4());
  const { redis, db, env: { REDIS_PREFIX: prefix } } = f;
  const [main, side] = await db.insert(sessions).values([
    { userId: f.userId, scopeId: "default", scopeType: "main" },
    { userId: f.userId, scopeId: "exhibit", scopeType: "side" },
  ]).returning();
  const bank = memoryKey(prefix, main), root = prefix + ":topics:" + bank;
  const due = prefix + ":topics:dream:due";
  const account = { db, prefix, bank };
  const config = { db, baseURL: p.options.baseURL, suggestions: true, dreaming: "on-demand" as const };
  const request = connection(config.baseURL, undefined, bank, AbortSignal.timeout(10000));
  const memory = createMemoryService({ adapter: () => { throw Error("No fact writes"); },
    model, redis, prefix, organizer: config });
  const agent = memoryOrganizer(config, prefix, redis, model, memory.ingestTurnAsync);
  const tick = agent.dream!;
  const controls = (session = main) => createMemoryPages({ ...config, redis, prefix })(session)
    .controls!(AbortSignal.timeout(10000));
  const input = await db.insert(messages).values([main, side].map(s => ({
    sessionId: s.id, role: "user" as const, status: "done" as const, content: "PRIVATE_TRANSCRIPT",
  }))).returning();
  const rows = input.map(({ id, sessionId }, i) => ({ ...fact(lines[i], i + 1), type: "world" as const,
    mentioned_at: new Date(Date.now() - i * 1000).toISOString(), document_id: "turn-" + id + "-fact-0",
    metadata: { message_id: id, session_id: sessionId } }));
  p.banks.set(bank, []);
  p.state.rows = p.state.hits = p.state.cited = rows;
  p.state.body = lines.join("\n");
  const turns = input.map(({ id, sessionId, createdAt }) => ({ id, sessionId,
    timestamp: createdAt.toISOString(), explicit: false, user: "", assistant: "" }));
  const plan = { candidates: [], groups: [], ignored: [], deferred: [],
    facts: turns.map((source, i) => ({ source, entities: [], text: lines[i] })) };
  for (const hash of admissions(turns, plan)) await redis.zadd(root + ":admitted", Date.now(), hash);
  await redis.mset(root + ":revision", "1", root + ":dream:ready", "1");
  async function run() {
    expect((await controls().show()).checking).toBe(true);
    await tick();
    return controls().show();
  }
  async function choose(text = "整理第一条") {
    const c = controls();
    const view = await c.show();
    expect(view.suggestions.length).toBe(1);
    const title = view.suggestions[0].title.replace(/<[^>]+>/g, "");
    await c.shown("msg", "1. " + title + "，主聊和侧聊共享");
    expect(await c.resolve(text, "msg")).toBeUndefined();
    expect(c.display).toBe("1. " + title + "。选中后主聊和侧聊共享。");
    await c.shown("msg", c.display!);
    const command = await c.resolve(text, "msg");
    expect(command).toBeDefined();
    const [message] = await db.insert(messages).values({ sessionId: main.id, role: "user", status: "done", content: text }).returning();
    await db.transaction(tx => registerMemory(tx, prefix, main, message.id, "organize", undefined, command));
    memory.ingestTurnAsync(main, text, "", { goal: "organize", control: true, explicit: true, messageId: message.id });
    await redis.ping();
    return async () => {
      await agent.step(bank);
      const [task] = await db.select().from(asyncTasks).where(eq(asyncTasks.id, message.id));
      return task.payload.outcome;
    };
  }
  async function page(title: string, own = true) {
    const tree = await initialize(request, await directory(request));
    const result = await create(request, tree, folder, title);
    const page = (await directory(request)).pages.find(e => e.pageId === result.page.pageId)!;
    if (own) await rememberGeneration(redis, root, request, page, p.state.body);
    return page;
  }
  async function retry() {
    await redis.del(root + ":dream:cool");
    await redis.zadd(due, 0, bank);
    await tick();
  }
  return { p, model, account, config, memory, root, due, redis, rows, db, main, side, plan, turns, controls,
    bank, request, run, tick, choose, page, retry, async close() { await p.server.stop(true); await f.close(); } };
}

test("Dreaming coalesces checks, augments online evidence and binds rejection across rooms and retries", async () => {
  const actions = { ...result, suggestions: [proposal, { ...proposal, title: "展台安排" }] };
  const f = await setup(script(actions, actions));
  const { redis, root, bank, rows, account, request } = f;
  try {
    await discover(redis, root, request, script({ suggestions: [{ title: "春季市集", folder, evidence: [1, 2] }] }),
      AbortSignal.timeout(5000), "1", rows, [], new Set(), account);
    expect((await f.controls().show()).suggestions).toHaveLength(1);
    await Promise.all([f.tick(), f.tick()]);
    expect(f.model.doGenerateCalls).toHaveLength(1);
    const prompt = JSON.stringify(f.model.doGenerateCalls);
    for (const secret of ["PRIVATE_TRANSCRIPT", bank, ...f.turns.flatMap(t => [t.id, t.sessionId])])
      expect(prompt).not.toContain(secret);
    expect(await f.controls(f.side).show()).toMatchObject({ checking: false, suggestions: [{ conversations: 2 }] });
    expect((await directory(request)).pages).toBeEmpty();
    const execute = await f.choose("拒绝第一条");
    expect(await execute()).toBe("rejected");
    await redis.mset(root + ":revision", "2", root + ":dream:ready", "2");
    await f.retry();
    expect((await f.controls().show()).suggestions).toBeEmpty();
    expect(f.model.doGenerateCalls).toHaveLength(1);
    expect(f.p.calls.some(c => ["PUT", "PATCH", "DELETE"].includes(c.method) || c.path === "/pages")).toBe(false);
  } finally { await f.close(); }
});

test("A late answer cannot revive a forgotten or superseded revision", async () => {
  let changed!: () => Promise<void>;
  const f = await setup(new MockLanguageModelV4({ async doGenerate() {
    await changed();
    return generated({ type: "text", text: JSON.stringify(result) });
  } }));
  try {
    changed = async () => {
      expect(await f.redis.get(f.root + ":lock")).toBeNull();
      await f.redis.incr(f.root + ":revision");
      await f.redis.del(f.root + ":admitted", f.root + ":dream:ready", f.root + ":suggestions");
    };
    await f.run();
    expect(f.model.doGenerateCalls).toHaveLength(1);
    expect(await f.redis.get(f.root + ":suggestions")).toBeNull();
    expect(await f.redis.get(f.root + ":dream:done")).toBeNull();
  } finally { await f.close(); }
});

for (const cause of ["masked", "foreign", "restricted", "untracked", "replacement", "old", "same-room"]) {
  test("Skip unsafe or insufficient cross-room evidence: " + cause, async () => {
    const f = await setup();
    const { db, rows, turns, plan, redis, root } = f;
    try {
      const id = turns[1].id;
      if (cause === "masked") await db.insert(memoryMasks).values({ messageId: id });
      if (cause === "foreign") await db.update(sessions).set({ userId: crypto.randomUUID() }).where(eq(sessions.id, f.side.id));
      if (cause === "restricted") {
        const [hash] = admissions(turns, { ...plan, restricted: [id] });
        expect(admissions([turns[0], { ...turns[1], noPage: true }], plan)).toEqual([hash]);
        await redis.del(root + ":admitted");
        await redis.zadd(root + ":admitted", Date.now(), hash);
      }
      if (cause === "untracked") await redis.del(root + ":admitted");
      if (cause === "replacement") rows[1].text = "身份已换";
      if (cause === "old") rows[1].mentioned_at = "2000-01-01T00:00:00Z";
      if (cause === "same-room") {
        await db.update(messages).set({ sessionId: f.main.id }).where(eq(messages.id, id));
        turns[1].sessionId = rows[1].metadata.session_id = f.main.id;
        for (const hash of admissions(turns, plan)) await redis.zadd(root + ":admitted", Date.now(), hash);
      }
      expect((await f.run()).suggestions).toBeEmpty();
      expect(f.model.doGenerateCalls).toHaveLength(0);
    } finally {
      if (cause === "foreign") await db.update(sessions).set({ userId: f.main.userId }).where(eq(sessions.id, f.side.id));
      await f.close();
    }
  });
}

test("Retries do not advance failed work, changed facts revoke the selected version", async () => {
  const f = await setup();
  try {
    f.p.state.fail = "/memories/get";
    await expect(f.run()).rejects.toThrow();
    expect(await f.redis.get(f.root + ":dream:done")).toBeNull();
    expect(await f.redis.zscore(f.due, f.bank)).toBeTruthy();
    f.p.state.fail = "";
    await f.retry();
    const execute = await f.choose();
    f.rows[0].text = "改到周五。";
    expect((await f.controls().show()).suggestions).toBeEmpty();
    expect(await execute()).toBe("expired");
    expect((await directory(f.request)).pages).toBeEmpty();
  } finally { await f.close(); }
});

for (const action of ["append", "compare", "manual", "locked", "changed", "redirect"]) {
  test("Existing page target stays bound: " + action, async () => {
    const two = action === "compare" || action === "redirect";
    const kind = action === "compare" ? "compare" : "append";
    const item = { ...proposal, kind, pages: kind === "compare" ? [1, 2] : [1] };
    const f = await setup(script({ ...result, suggestions: [item] }));
    try {
      const a = await f.page("布展安排", action !== "manual");
      const b = two ? await f.page("春季市集") : undefined;
      f.p.state.cited = [f.rows[0]];
      if (action === "locked") await setLocked(f.redis, f.root, f.request, a, true);
      const view = await f.run();
      if (action === "manual" || action === "locked") {
        expect(view.suggestions).toBeEmpty();
      } else {
        expect(view.suggestions).toMatchObject([{ kind }]);
        const execute = await f.choose();
        if (action === "compare") expect(await execute()).toBe("compared");
        else if (action === "changed") {
          f.p.state.body = "手写新正文";
          expect(await execute()).toBe("expired");
        } else {
          const target = b ?? a;
          f.model.doGenerate = async () => generated({ type: "text", text: JSON.stringify({
            ...select(target.pageId), action: "refresh", required: [1, 2],
          }) });
          await execute();
        }
      }
      const writes = f.p.calls.filter(c => c.path.endsWith("/refresh"));
      expect(writes.map(c => c.path)).toEqual(action === "append" ? ["/mental-models/" + a.modelId + "/refresh"] : []);
      expect(f.p.calls.filter(c => c.path === "/pages")).toHaveLength(two ? 2 : 1);
      expect(f.p.calls.some(c => ["DELETE", "PATCH"].includes(c.method))).toBe(false);
    } finally { await f.close(); }
  });
}

test("Repeated failures back off without recording successful progress", async () => {
  const f = await setup();
  try {
    f.p.state.fail = "/memories/list";
    await expect(f.run()).rejects.toThrow();
    await expect(f.retry()).rejects.toThrow();
    await expect(f.retry()).rejects.toThrow();
    await f.retry();
    expect(f.p.calls.filter(c => c.path === "/memories/list")).toHaveLength(3);
    expect(await f.redis.get(f.root + ":dream:done")).toBeNull();
    expect(await f.redis.get(f.root + ":dream:failed")).toBe("1");
    expect(await f.redis.zscore(f.due, f.bank)).toBeNull();
    expect((await f.controls().show()).checking).toBe(false);
  } finally { await f.close(); }
});

test("Idle checks defer for activity in any room and the existing gateway poller handles demand", async () => {
  const f = await setup();
  const stop = f.memory.startTopicProcessing();
  try {
    const idle = dreamWorker(f.config, f.account.prefix, f.redis, true);
    await f.redis.zadd(f.due, 0, f.bank);
    await idle();
    expect(Number(await f.redis.zscore(f.due, f.bank))).toBeGreaterThan(Date.now() + 800000);
    expect(f.model.doGenerateCalls).toHaveLength(0);
    await f.redis.del(f.root + ":dream:cool");
    expect((await f.controls().show()).checking).toBe(true);
    for (let i = 0; i < 36 && !await f.redis.get(f.root + ":dream:done"); i++) await Bun.sleep(100);
    expect(await f.redis.get(f.root + ":dream:done")).toBe("1");
    expect((await f.controls().show()).suggestions).toHaveLength(1);
    expect(f.model.doGenerateCalls).toHaveLength(1);
    expect((await directory(f.request)).pages).toBeEmpty();
  } finally { stop(); await f.memory.drain(); await f.close(); }
}, 7000);

test("An obsolete fact cannot survive the review or re-enter the next online window", async () => {
  const f = await setup(script({ obsolete: [2], suggestions: [proposal] }));
  try {
    const online = script({ suggestions: [{ title: proposal.title, folder, evidence: [1, 2] }] });
    const record = () => discover(f.redis, f.root, f.request, online, AbortSignal.timeout(5000),
      "1", f.rows, [], new Set(), f.account);
    await record();
    expect((await f.controls().show()).suggestions).toHaveLength(1);
    await f.tick();
    await record();
    expect((await f.controls().show()).suggestions).toBeEmpty();
    expect(online.doGenerateCalls).toHaveLength(1);
  } finally { await f.close(); }
});

test("A transient planner failure retries the bound choice once, without a duplicate native create", async () => {
  let calls = 0;
  const f = await setup(new MockLanguageModelV4({ async doGenerate() {
    if (++calls === 2) throw Error("retryable");
    const out = calls === 1 ? result : calls === 3 ?
      { action: "create", title: proposal.title, folder, pageId: null, required: [1, 2] } :
      { complete: true, accurate: true };
    return generated({ type: "text", text: JSON.stringify(out) });
  } }));
  try {
    await f.run();
    const execute = await f.choose();
    expect(await execute()).toBeUndefined();
    expect((await directory(f.request)).pages).toBeEmpty();
    expect(await execute()).toBeUndefined();
    expect(await execute()).toBe("verified");
    await execute();
    expect(f.p.calls.filter(c => c.path === "/pages")).toHaveLength(1);
    const pages = createMemoryPages({ ...f.config, redis: f.redis, prefix: f.account.prefix })(f.side);
    const [visible] = await pages.list();
    expect(visible.title).toBe(proposal.title);
    await f.db.insert(memoryMasks).values({ messageId: f.turns[0].id });
    expect(await pages.list()).toBeEmpty();
    expect(await pages.read(visible.pageId)).toEqual({ status: "not_found" });
  } finally { await f.close(); }
});

test("A foreign world row outside the selected evidence prevents native generation", async () => {
  const f = await setup();
  try {
    await f.run();
    const execute = await f.choose();
    f.rows.push({ ...f.rows[0], id: crypto.randomUUID(), metadata: {
      message_id: crypto.randomUUID(), session_id: crypto.randomUUID(),
    } });
    f.model.doGenerate = async () => generated({ type: "text", text: JSON.stringify({
      action: "create", title: proposal.title, folder, pageId: null, required: [1, 2],
    }) });
    expect(await execute()).toBe("incomplete");
    expect(f.p.calls.some(c => c.path === "/pages" || c.path === "/pages/folders")).toBe(false);
  } finally { await f.close(); }
});

test("A folder list is not a folder, even if a later extraction selects its only element", async () => {
  const f = await setup();
  try {
    f.p.state.rawReview = JSON.stringify({ ...result, findings: [], suggestions: [{ ...proposal, folder: [folder] }] });
    await expect(f.run()).rejects.toThrow();
    expect(f.model.doGenerateCalls).toHaveLength(1);
    expect(await f.redis.get(f.root + ":dream:done")).toBeNull();
    expect(await f.redis.get(f.root + ":suggestions")).toBeNull();
  } finally { await f.close(); }
});
