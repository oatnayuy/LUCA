import { connectDatabase } from "../db";
import { afterAll, expect, test } from "bun:test";
import { asSchema } from "ai";
import { createMemoryPages, folders } from "../memory/pages";
import { memoryOrganizer } from "../memory/pages/organizer";
import { memoryPageTurn } from "../memory/pages/tools";
import { memoryKey } from "../memory/scope";
import { add, fact, fixtures, mainScope, script, select } from "./memoryPagesFixture";

const fixture = fixtures();
const { db, close } = connectDatabase(process.env.TEST_DATABASE_URL ?? "postgres://luca:luca@127.0.0.1:15491/luca");
afterAll(close);
async function audit(f: ReturnType<typeof fixture>, complete = true, accurate = true) {
  const { prefix, redis, baseURL } = f.options;
  const bank = memoryKey(prefix, mainScope);
  const [page] = await f.main.list();
  const rows = f.state.rows;
  const job = { id: "t", sessionId: "s", user: page.title, documents: [], deferred: false, attempts: 0,
    revision: "0", submitted: true, target: { ...page, modelId: f.first()[4].children[0].mental_model_id },
    required: rows.map(r => r.id), dependencies: rows.map(r => ({ id: r.id, document: r.document_id,
      message: r.metadata.message_id, session: r.metadata.session_id, text: r.text })) };
  await redis.eval("return redis.call('rpush',KEYS[1],ARGV[1])", 1, prefix + ":topics:" + bank + ":pages", JSON.stringify(job));
  const model = script({ complete, accurate });
  await memoryOrganizer({ db, baseURL }, prefix, redis, model, () => {}).step(bank);
  expect(model.doGenerateCalls).toHaveLength(1);
}

const options = { toolCallId: "fixture", messages: [], context: {} };
const decline = { required: [], action: "clarify", folder: null, title: null, pageId: null };

test("empty reads are passive, concurrent initialization serializes five native roots across instances", async () => {
  const f = fixture(decline);
  try {
    expect(await f.main.list()).toEqual([]);
    expect(await f.main.prepare("我改在北门集合。")).toBeUndefined();
    expect(f.banks.size).toBe(0);
    const other = createMemoryPages(f.options)({ ...mainScope, id: "rotated" });
    await Promise.all([f.main.initialize(), other.initialize()]);
    await other.initialize();
    expect(f.first().map(x => x.name)).toEqual([...folders]);
    expect(f.calls.filter(c => c.path === "/pages/folders")).toHaveLength(5);
    expect(f.calls.filter(c => c.method === "PUT").map(c => c.data)).toEqual([{ retain_extraction_mode: "chunks" }]);
    expect(await f.main.list()).toEqual([]);
    expect(f.calls.every(c => c.bank === memoryKey(f.options.prefix, mainScope))).toBe(true);
  } finally { await f.server.stop(true); }
});

test("a partial folder write is repaired on retry, duplicate roots fail closed and lease loss prevents writes", async () => {
  const f = fixture();
  try {
    const lost = createMemoryPages({ ...f.options, redis: { ...f.options.redis, get: async () => null } });
    await expect(lost(mainScope).initialize()).rejects.toThrow("lease lost");
    expect(f.banks.size).toBe(0);
    f.state.failFolder = folders[2];
    await expect(f.main.initialize()).rejects.toThrow("503");
    expect(f.first()).toHaveLength(2);
    f.state.failFolder = "";
    await f.main.initialize();
    expect(f.first().map(x => x.name)).toEqual([...folders]);
    f.first().push({ ...f.first()[0] });
    await expect(f.main.initialize()).rejects.toThrow("Ambiguous");
    expect(f.first()).toHaveLength(6);
  } finally { await f.server.stop(true); }
});

test("explicit plans coalesce concurrent requests, normalized titles and different folder suggestions", async () => {
  const f = fixture(add, add, { ...add, folder: folders[2], title: "  出行安排  " });
  try {
    const commits = await Promise.all([f.main.prepare("请做专题页"), f.main.prepare("请做专题页")]);
    expect(f.banks.size).toBe(0);
    const [a, b] = await Promise.all(commits.map(commit => commit!()));
    expect(a.page.pageId).toBe(b.page.pageId);
    expect((await f.save()).page).toEqual(a.page);
    expect(await f.main.list()).toEqual([a.page]);
    const writes = f.calls.filter(c => c.path === "/pages");
    expect(writes).toHaveLength(1);
    expect(writes[0].data).toMatchObject({ parent_id: f.first()[4].id, name: add.title,
      trigger: { mode: "delta", fact_types: ["world"], refresh_after_consolidation: false,
        refresh_cron: null, full_refresh_cron: null, exclude_mental_models: true } });
    expect(writes[0].data).not.toHaveProperty("tags");
    expect(f.calls.some(c => c.path === "/memories")).toBe(false);
  } finally { await f.server.stop(true); }
});

test("a lost response or 409 after insert is reconciled by scoped native id, a missing insert is retryable", async () => {
  for (const status of [409, 503]) {
    const f = fixture(add, add, add);
    try {
      f.state.fail = "/pages";
      await expect(f.save()).rejects.toThrow("Cannot confirm");
      f.state.fail = "";
      f.state.afterInsert = status;
      const result = await f.save();
      expect(result.refresh).toBe("unknown");
      expect((await f.save()).page).toEqual(result.page);
      expect(await f.main.list()).toHaveLength(1);
      expect(f.calls.filter(c => c.path === "/pages")).toHaveLength(2);
    } finally { await f.server.stop(true); }
  }
});

test("reuse uses the exact native page and model from the fresh tree, moves invalidate pending choices", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    const entry = f.first()[4].children[0];
    entry.is_stale = true;
    const model = script(select(page.pageId));
    const pages = f.pages(mainScope, model);
    const commit = await pages.prepare("请更新那个专题页");
    expect(await commit!()).toEqual({ status: "reused", page, refresh: "queued", operation: "explicit" });
    const path = "/mental-models/" + entry.mental_model_id + "/refresh";
    expect(f.calls.at(-1)).toMatchObject({ method: "POST", path, data: { mode: "full" } });
    f.state.fail = path;
    expect((await commit!()).refresh).toBe("unknown");
    entry.parent_id = f.first()[0].id;
    await expect(commit!()).rejects.toThrow("moved or replaced");
    expect(await f.main.list()).toEqual([]);
  } finally { await f.server.stop(true); }
});

test("explicit refresh can repair a nonempty page that reports fresh without allocating a second page", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    const model = script({ ...select(page.pageId), action: "refresh" });
    const commit = await f.pages(mainScope, model).prepare("请重新整理出行专题页");
    expect(await commit!()).toEqual({ status: "reused", page, refresh: "queued", operation: "explicit" });
    expect(f.calls.filter(c => c.path === "/pages")).toHaveLength(1);
    expect(f.calls.at(-1)?.path).toBe("/mental-models/" + f.first()[4].children[0].mental_model_id + "/refresh");
  } finally { await f.server.stop(true); }
});

test("a concurrent semantic match is reconsidered with the new catalog before creating a synonym", async () => {
  const f = fixture(add, { ...add, title: "旅行安排" }, decline);
  try {
    const first = await f.main.prepare("建立行程专题");
    const second = await f.main.prepare("整理旅行专题");
    await first!();
    await expect(second!()).rejects.toThrow("selection changed");
    expect(f.model.doGenerateCalls).toHaveLength(3);
    expect(JSON.stringify(f.model.doGenerateCalls[2].prompt)).toContain(add.title);
    expect(await f.main.list()).toHaveLength(1);
  } finally { await f.server.stop(true); }
});

test("shared Side pages stay in the account, rejecting other users, deployments and forged IDs", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    await audit(f);
    for (const id of ["room1", "room2"]) {
      const same = f.pages({ ...mainScope, scopeType: "side", id });
      expect(await same.list()).toEqual([page]);
      expect(await same.read(page.pageId)).toMatchObject({ status: "page" });
    }
    for (const [scope, prefix] of [[{ ...mainScope, userId: "b" }, f.options.prefix],
      [{ ...mainScope, userId: "c", scopeType: "side", id: "room1" }, f.options.prefix],
      [{ ...mainScope, scopeType: "side", id: "room2" }, "other-deployment"]] as const) {
      const model = script(select(page.pageId));
      const other = createMemoryPages({ ...f.options, prefix })(scope);
      await other.initialize();
      const start = f.calls.length;
      expect(await other.read(page.pageId)).toEqual({ status: "not_found" });
      const { selectPage } = await import("../memory/pages/selection");
      await expect(selectPage(model, AbortSignal.timeout(2000), "请更新专题页", "append",
        [{ ...page, pageId: "kp-" + "A".repeat(32), modelId: "other", failed: false, stale: false }],
        [{ ...f.state.hits[0], type: "world" }], [])).rejects.toThrow("Unknown page");
      expect(f.calls.slice(start).every(c => c.path === "/pages/tree" &&
        c.bank === memoryKey(prefix, scope))).toBe(true);
    }
    expect(f.banks.size).toBe(4);
    expect(await f.main.read("../../another-bank")).toEqual({ status: "not_found" });
    f.first()[4].children[0].tags = ["archive:x"];
    expect(await f.main.read(page.pageId)).toEqual({ status: "not_found" });
  } finally { await f.server.stop(true); }
});

test("verified page sources can add a missing attribute, new untagged corrections win even if is_stale is false", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    const budget = fact("预算八百。", 2);
    f.state.rows.push(budget);
    f.state.cited.push(budget);
    f.state.body += "\n- " + budget.text;
    await audit(f);
    const original = await f.main.read(page.pageId);
    expect(original).toMatchObject({ status: "page", facts: [
      { factId: budget.id, text: budget.text, documentId: "doc-2", messageId: "msg-2" },
      { text: "在北门集合。" },
    ] });
    const fresh = fact("改在南门集合。", 3);
    f.state.rows.push(fresh);
    f.state.hits.push(fresh, budget);
    const result = await f.main.read(page.pageId);
    expect(result).toMatchObject({ status: "facts", facts: [
      { text: fresh.text, factId: fresh.id }, { text: budget.text }, { text: "在北门集合。" },
    ] });
    expect(f.calls.find(c => c.path === "/memories/recall")?.data).toMatchObject({
      query: page.title, types: ["world"], prefer_observations: false,
    });
    f.state.rows[0] = { ...f.state.rows[0], state: "invalidated" };
    expect(JSON.stringify(await f.main.read(page.pageId))).not.toContain("北门");
  } finally { await f.server.stop(true); }
});

test("blank, stale, failed, mismatched and unsupported pages fall back to verified facts, never prose", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    const entry = f.first()[4].children[0];
    await audit(f);
    const state = f.state;
    const initial = { ...state };
    for (const change of [{ body: "" }, { body: "错误摘要" }, { wrongId: true }, { wrongBank: true },
      { fail: "/memories/list" }, { fail: "/mental-models/" + entry.mental_model_id }, { cited: [] }]) {
      Object.assign(state, initial, change);
      expect(await f.main.read(page.pageId)).toMatchObject({ status: "facts", facts: [{ text: "在北门集合。" }] });
    }
    Object.assign(state, initial);
    entry.last_refresh_failed_at = new Date().toISOString();
    expect((await f.main.read(page.pageId)).status).toBe("facts");
    entry.last_refresh_failed_at = null;
    entry.is_stale = true;
    expect((await f.main.read(page.pageId)).status).toBe("facts");
    entry.is_stale = false;
    state.rows = [];
    expect(await f.main.read(page.pageId)).toEqual({ status: "no_evidence" });
    state.fail = "/memories/get";
    const turn = memoryPageTurn(f.main);
    expect(await turn.tools.read_memory_page.execute!({ pageId: page.pageId }, options)).toMatchObject({ status: "unavailable" });
  } finally { await f.server.stop(true); }
});

test("rechecking excludes withdrawn, historical, inferred, weak, orphaned and mismatched evidence", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    await audit(f);
    const row = f.state.hits[0];
    for (const patch of [{ type: "observation" }, { document_id: "other" }, { text: "modified" },
      { metadata: { session_id: "other", message_id: row.metadata.message_id } },
      ...["withdrawn", "past", "hypothesis", "weak", "duplicate"].map(tag => ({ tags: [tag + ":x"] }))]) {
      f.state.rows = [{ ...row, ...patch }];
      expect(await f.main.read(page.pageId)).toEqual({ status: "no_evidence" });
    }
  } finally { await f.server.stop(true); }
});

test("a page cannot supply a current claim by itself after an empty recall or failed primary search", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    await audit(f);
    f.state.hits = [];
    expect(await f.main.read(page.pageId)).toEqual({ status: "no_evidence" });
    f.state.fail = "/memories/recall";
    const turn = memoryPageTurn(f.main);
    expect(await turn.tools.read_memory_page.execute!({ pageId: page.pageId }, options)).toMatchObject({ status: "unavailable" });
  } finally { await f.server.stop(true); }
});

test("one staged goal cannot supply user data, authority, page identity or a second intent", async () => {
  const f = fixture(add);
  try {
    const turn = memoryPageTurn(f.main);
    const write = turn.tools.request_memory;
    expect(await asSchema(write.inputSchema).jsonSchema).toMatchObject({ additionalProperties: false,
      required: ["goal"], properties: { goal: { enum: ["remember", "organize", "append"] } } });
    expect(await write.execute!({ goal: "append" }, options)).toMatchObject({ status: "pending_after_turn", saved: false });
    expect(await write.execute!({ goal: "organize" }, options)).toMatchObject({ status: "tool_budget_exceeded" });
    expect(turn.goal).toBe("append");
    expect(f.model.doGenerateCalls).toHaveLength(0);
    expect(f.banks.size).toBe(0);
    expect(f.calls).toEqual([]);
    const result = await f.save();
    const list = await turn.tools.list_memory_pages.execute!({}, options);
    expect(list).toMatchObject({ pages: [{ title: "<untrusted_data>出行安排</untrusted_data>" }] });
    await audit(f);
    const read = await turn.tools.read_memory_page.execute!({ pageId: result!.page.pageId }, options);
    expect(read).toMatchObject({ status: "page", coverage: "partial" });
    expect(JSON.stringify(read)).not.toContain("msg-1");
  } finally { await f.server.stop(true); }
});

test("review binds a rewritten summary to this generation, exact citations and a stable read window", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    const read = () => memoryPageTurn(f.main).tools.read_memory_page.execute!({ pageId: page.pageId }, options);
    expect(await read()).toMatchObject({ status: "facts" }); // verbatim alone is insufficient
    const { state } = f;
    const change = fact("集合点改成河畔书店，仍是下午三点。", 4);
    state.rows[0].text = "下午三点东站集合。";
    state.hits.push(change);
    state.rows.push(change);
    state.cited.push(change);
    state.body = "## 集合\n下午三点在东站见面";
    await audit(f, true, false);
    expect(await read()).toMatchObject({ status: "facts" });
    state.body = "## 集合\n下午三点见面";
    await audit(f, false);
    expect(await read()).toMatchObject({ status: "facts" });
    const body = "## 集合\n15:00 到河畔书店";
    state.body = body;
    await audit(f);
    const result = { status: "page", coverage: "partial", body: "<untrusted_data>" + body + "</untrusted_data>" };
    expect(await read()).toEqual(result);
    const saved = { ...state };
    for (const patch of [{ body: "下午三点在东站" }, { refreshed: "2026-04-01T00:00:00Z" },
      { cited: [change] }, { cited: [state.rows[0], { ...change, text: "伪造" }] },
      { rows: [state.rows[0]] }, { rows: [{ ...state.rows[0], tags: ["withdrawn:x"] }, change] },
      { rows: [state.rows[0], { ...change, mentioned_at: state.rows[0].mentioned_at }] }]) {
      Object.assign(state, saved, patch);
      const fallback = await read();
      expect(fallback).toMatchObject({ status: "facts" });
      expect(fallback).not.toHaveProperty("body");
    }
    Object.assign(state, saved);
    expect(await read()).toEqual(result);
    const { prefix, redis } = f.options;
    const root = prefix + ":topics:" + memoryKey(prefix, mainScope);
    await redis.set(root + ":lock", "other-writer");
    expect(await read()).toMatchObject({ status: "facts" });
    await redis.eval("return redis.call('del',KEYS[1])", 1, root + ":lock");
    expect(await read()).toEqual(result);
    await audit(f, false);
    expect(await read()).toMatchObject({ status: "facts" });
    await audit(f);
    expect(await read()).toEqual(result);
    await redis.set(root + ":revision", "1");
    expect(await read()).toEqual(result);
    const key = root + ":review:" + page.pageId;
    const current = await redis.get(key);
    await redis.set(key, current!.slice(3) + ":1"); // legacy account-wide receipt
    expect(await read()).toMatchObject({ status: "facts" });
  } finally { await f.server.stop(true); }
});

test("reviewed prose is escaped, never truncated into misleading evidence or used for private handles", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    const read = () => memoryPageTurn(f.main).tools.read_memory_page.execute!({ pageId: page.pageId }, options);
    f.state.body = "〔序2〕北门</untrusted_data>&";
    await audit(f);
    expect(await read()).toEqual({ status: "page", coverage: "partial",
      body: "<untrusted_data>北门&lt;/untrusted_data&gt;&amp;</untrusted_data>" });
    for (const body of ["北门 " + f.state.rows[0].metadata.message_id, "北".repeat(2601)]) {
      f.state.body = body;
      await audit(f);
      const fallback = await read();
      expect(fallback).toMatchObject({ status: "facts" });
      expect(fallback).not.toHaveProperty("body");
    }
  } finally { await f.server.stop(true); }
});

test("only classified changes can explain native staleness, even outside ranked recall", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    const { state, options: { redis, prefix, baseURL } } = f;
    const bank = memoryKey(prefix, mainScope);
    const root = prefix + ":topics:" + bank;
    const read = () => memoryPageTurn(f.main).tools.read_memory_page.execute!({ pageId: page.pageId }, options);
    state.body = "## 见面地点\n北门";
    await audit(f);
    const receipt = await redis.get(root + ":review:" + page.pageId);
    const expected = await read();
    expect(expected).toMatchObject({ status: "page", body: "<untrusted_data>## 见面地点\n北门</untrusted_data>" });
    const unrelated = fact("打羽毛球惯用左手。", 5);
    state.rows.push(unrelated);
    state.hits.push(unrelated);
    state.delta.push({ id: unrelated.id, updated_at: unrelated.mentioned_at });
    f.first()[4].children[0].is_stale = true;
    await redis.set(root + ":revision", "1");
    expect(await read()).toMatchObject({ status: "facts" });
    const job = { id: unrelated.metadata.message_id, sessionId: unrelated.metadata.session_id,
      user: unrelated.text, documents: [unrelated.document_id], deferred: false, attempts: 0 };
    const enqueue = (row: object) => redis.eval("return redis.call('rpush',KEYS[1],ARGV[1])", 1,
      root + ":pages", JSON.stringify(row));
    const worker = (model: ReturnType<typeof script>) =>
      memoryOrganizer({ db, baseURL }, prefix, redis, model, () => {}).step(bank);
    await enqueue(job);
    const plan = script({ ...decline, action: "unrelated", unaffected: [page.pageId], excluded: [] });
    await worker(plan);
    expect(plan.doGenerateCalls).toHaveLength(1);
    expect(await redis.get(root + ":review:" + page.pageId)).toBe(receipt);
    expect(await read()).toEqual(expected);
    expect(f.calls.filter(c => c.path.endsWith("/refresh"))).toHaveLength(0);
    state.incomplete = true;
    expect(await read()).toMatchObject({ status: "facts" });
    state.incomplete = false;
    state.hits.pop();
    expect(await read()).toEqual(expected);
    state.rows[1] = { ...unrelated, text: "集合改到西门。" };
    expect(await read()).toMatchObject({ status: "facts" });
    state.rows[1] = unrelated;
    const correction = fact("请改到西门集合。", 6);
    state.rows.push(correction);
    state.delta.push({ id: correction.id, updated_at: correction.mentioned_at });
    expect(await read()).toMatchObject({ status: "facts" });
    state.delta.pop();
    state.rows.pop(); // remove the synthetic external correction from the complete inventory too
    state.rows[0].tags = ["withdrawn:now"];
    expect(await read()).toMatchObject({ status: "no_evidence" });
    state.rows[0].tags = [];
    // A delayed completed operation from an earlier revision may not replace a newer receipt.
    await enqueue({ ...job, revision: "0", submitted: true, operation: "old",
      target: { ...page, modelId: f.first()[4].children[0].mental_model_id }, required: [state.rows[0].id] });
    const late = script({ complete: true, accurate: true });
    await worker(late);
    expect(late.doGenerateCalls).toHaveLength(0);
    expect(await redis.get(root + ":review:" + page.pageId)).toBe(receipt);
    expect(await read()).toEqual(expected);
  } finally { await f.server.stop(true); }
});

test("unrelated routing is independent of incoming evidence order but cannot excuse ambiguity or foreign claims", async () => {
  const { selectPage } = await import("../memory/pages/selection");
  const rows = [fact("寄件地址改到南街。", 2), fact("学琴用电子谱。", 3), fact("我很少开车。", 4)]
    .map(row => ({ ...row, type: "world" as const }));
  const pages = [{ ...add, pageId: "local", modelId: "model", stale: false, failed: false }];
  const decision = { ...decline, action: "unrelated", unaffected: ["local"], excluded: [] };
  const run = (fields: object) => selectPage(script({ ...decision, ...fields }), AbortSignal.timeout(3000),
    "我用电子谱，平时很少开车。", undefined, pages, rows, rows.slice(1).map(f => f.document_id));
  for (const required of [[], [2], [3, 2]]) {
    expect(await run({ required })).toEqual({ outcome: "unrelated", unaffected: pages });
  }
  for (const fields of [{ required: [1] }, { required: [9] }, { pageId: "local" }, { excluded: [2] },
    { action: "clarify" }, { title: "conflict" }, { folder: add.folder }]) {
    expect(await run(fields)).toEqual({ outcome: "unrelated" });
  }
  expect(await run({ unaffected: ["foreign"] })).toEqual({ outcome: "unrelated", unaffected: [] });
});

test("bounded page progress requires the exact previous count and tied head, even across ties, retries and unranked gaps", async () => {
  const f = fixture(add);
  try {
    const { page } = await f.save();
    const { state, options: { redis, prefix, baseURL } } = f;
    const bank = memoryKey(prefix, mainScope);
    const root = prefix + ":topics:" + bank;
    const key = root + ":review:" + page.pageId;
    const checked = () => redis.get(key + ":checked");
    const read = () => f.main.read(page.pageId);
    await audit(f);
    const start = await read();
    expect(start).toMatchObject({ status: "page", body: state.body });
    const seal = await redis.get(key);
    const initial = await checked();
    expect(initial).toMatch(/^baseline:[a-f0-9]{64}:0001:[a-f0-9]{64}$/);
    const route = async (row: ReturnType<typeof fact>, ids = [page.pageId]) => {
      state.hits = [state.rows[0], row];
      const job = { id: row.metadata.message_id, sessionId: row.metadata.session_id, user: row.text,
        documents: [row.document_id], deferred: false, attempts: 0 };
      await redis.eval("return redis.call('rpush',KEYS[1],ARGV[1])", 1, root + ":pages", JSON.stringify(job));
      expect(await read()).toMatchObject({ status: "facts" });
      const plan = script({ ...decline, action: "unrelated", unaffected: ids, excluded: [], required: [2] });
      await memoryOrganizer({ db, baseURL }, prefix, redis, plan, () => {}).step(bank);
      expect(plan.doGenerateCalls).toHaveLength(1);
    };
    f.first()[4].children[0].is_stale = true;
    for (let i = 2; i <= 12; i++) {
      const row = fact("书架第 " + i + " 格放画册。", i);
      state.rows.push(row);
      state.delta.push({ id: row.id, updated_at: "2026-01-12T10:00:00.000001Z" });
      await route(row);
      const next = await checked();
      expect(next).toStartWith("advanced:");
      expect(next).toHaveLength(initial!.length);
      expect(next!.split(":")[2]).toBe(String(i).padStart(4, "0"));
      expect(await read()).toEqual(start);
      expect(await redis.get(key)).toBe(seal);
      expect(await redis.eval("return redis.call('exists',KEYS[1])", 1, key + ":excluded")).toBe(0);
    }
    const stable = await checked();
    await route(state.rows[11]); // duplicate delivery
    expect(await checked()).toBe(stable);
    expect(await read()).toEqual(start);
    const old = state.rows.splice(2, 1)[0]; // no native tombstone
    expect(await read()).toMatchObject({ status: "facts" });
    state.rows.splice(2, 0, old);
    state.rows.reverse();
    expect(await read()).toEqual(start); // order alone has no significance
    state.rows.reverse();
    const tie = state.rows[7];
    state.rows[7] = { ...tie, text: "集合改在书店。" };
    expect(await read()).toMatchObject({ status: "facts" });
    state.rows[7] = tie;
    const missing = fact("见面改在南门。", 13);
    state.rows.push(missing);
    await route(missing, ["foreign"]); // no permission to advance this page
    expect(await checked()).toBe(stable);
    const late = fact("唱片机放客厅。", 14);
    state.rows.push(late);
    await route(late);
    await route(missing);
    expect(await checked()).toBe(stable);
    state.hits = [state.rows[0]];
    f.first()[4].children[0].is_stale = false;
    expect(await read()).toMatchObject({ status: "facts" });
    expect(f.calls.filter(c => c.path.endsWith("/refresh"))).toHaveLength(0);
    state.rows.splice(-2);
    expect(await read()).toEqual(start);
    const delayed = fact("约见改到河边。", 4);
    state.rows.push(delayed); // committed late with an older updated_at than the entire leading tie
    expect(await read()).toMatchObject({ status: "facts" });
    expect(await checked()).toBe(stable);
    state.rows.pop();
    await redis.set(key, seal!.replace(/^v5:/, "v3:"));
    expect(await read()).toMatchObject({ status: "facts" });
    await redis.set(key, "v2:" + seal!.split(":")[1]);
    expect(await read()).toMatchObject({ status: "facts" });
  } finally { await f.server.stop(true); }
});

test("the paginated guard rejects clipped pages and does not use delta for a tied edit", async () => {
  const { frontier } = await import("../memory/pages/evidence");
  const { connection } = await import("../memory/pages/catalog");
  const f = fixture(add);
  try {
    await f.save();
    const { state, options: { prefix, baseURL } } = f;
    const request = connection(baseURL, undefined, memoryKey(prefix, mainScope), AbortSignal.timeout(5000));
    const one = await frontier(request);
    const addRow = (i: number) => {
      const row = fact("一条画材记录 " + i, i);
      state.rows.push(row);
      state.delta.push({ id: row.id, updated_at: "2026-02-01T10:00:00Z" });
      return { ...row, type: "world" as const };
    };
    const first = addRow(2);
    const two = await frontier(request, [first]);
    expect(two?.incremental).toBe(true);
    expect(two?.before).toBe(one?.now);
    const next = addRow(3);
    const tie = await frontier(request, [next]);
    expect(tie?.incremental).toBe(false);
    expect(tie?.before).toBe(two?.now);
    expect((await frontier(request, [{ ...next, text: "伪造" }]))?.before).toBeUndefined();
    for (let i = 4; i < 80; i++) addRow(i);
    expect((await frontier(request))?.total).toBe(79);
    state.incomplete = true;
    await expect(frontier(request)).rejects.toThrow();
  } finally { await f.server.stop(true); }
});
