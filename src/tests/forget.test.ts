import { test, expect } from "bun:test";
import { eq } from "drizzle-orm";
import { erasures, followUps, messages, memoryVisible, sessions } from "../db/schema";
import { excision } from "../memory/hindsight/erasure";
import { eraser, refreshPage } from "../memory/forget";
import { deniedDocuments, pageWritesHeld, staleInputs } from "../memory/barrier";
import { memoryKey } from "../memory/scope";
import { topicQueue } from "../memory/topicQueue";
import { decodeEvidence } from "../memory/hindsight/evidence";
import { gatewayFixture } from "./gatewayFixture";
import { MockLanguageModelV4 } from "./model";
import { untrusted } from "../context/untrusted";
import { sideHistoryTools } from "../orchestrator/sideHistory";
import { connection } from "../memory/pages/catalog";
import { fixtures, add, mainScope, script } from "./memoryPagesFixture";

const command = "忘掉我的门牌号，周三上课的事还留着。";
const confirm = "确认删除上面这一组。";
const action = (intent: string, authority = command, whole = [1], mixed: number[] = []) =>
  ({ intent, authority, cuts: [], replyStyle: [], scope: "门牌号", whole, mixed });

async function fixture(...plans: object[]) {
  const f = await gatewayFixture(new MockLanguageModelV4());
  const prefix = f.env.REDIS_PREFIX;
  const [main, side] = await f.db.insert(sessions).values([
    { userId: f.userId, scopeId: "default", scopeType: "main", compactionSummary: "旧门牌", frozenMemorySnapshot: "旧门牌" },
    { userId: f.userId, scopeId: "课表", scopeType: "side" },
  ]).returning();
  const bank = memoryKey(prefix, main);
  const [origin] = await f.db.insert(messages).values({ sessionId: side.id, role: "user", status: "done", content: untrusted("我住在七号楼，周三上课。") }).returning();
  const rows = ["七号楼", "周三上课"].map((text, n) => ({
    text, mentioned_at: "2026-01-01T00:00:00Z", id: "00000000-0000-4000-8000-00000000000" + n,
    document_id: "turn-" + origin.id + "-fact-" + n, fact_type: "world", state: "valid",
    metadata: { message_id: origin.id, session_id: origin.sessionId },
  }));
  const deletes: string[] = [];
  const mode = { lost: false, ignore: false, race: false, writes: 0 };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.slice(("/v1/default/banks/" + bank).length);
    if (!url.pathname.startsWith("/v1/default/banks/" + bank + "/")) return new Response(null, { status: 403 });
    if (path === "/memories/list") {
      const items = rows.filter(r => r.state === url.searchParams.get("state"));
      return Response.json({ total: items.length, items });
    }
    if (path === "/pages/tree") return Response.json({ roots: [] });
    if (path === "/memories") {
      mode.writes++;
      const body = await req.json();
      const it = body.items[0], row = rows.find(r => r.document_id === it.document_id)!;
      if (!mode.ignore) {
        row.text = mode.race ? "另一次写入" : it.content;
        row.id = "10000000-0000-4000-8000-000000000002";
        row.mentioned_at = it.timestamp;
        row.metadata = it.metadata;
      }
      if (mode.lost) return Response.json({}, { status: 503 });
      return Response.json({ success: true, bank_id: bank, items_count: 1, async: false });
    }
    if (path === "/memories/get") return Response.json({ items: Object.fromEntries(rows.map(r => [r.id, r])), missing: (await req.json()).ids.filter((id: string) => !rows.some(r => r.id === id)) });
    const i = rows.findIndex(r => path === "/documents/" + r.document_id);
    if (i < 0) return Response.json({ detail: "Document not found" }, { status: 404 });
    if (req.method === "DELETE") {
      if (!mode.ignore) deletes.push(rows.splice(i, 1)[0].document_id);
      if (mode.lost) return Response.json({}, { status: 503 });
      return Response.json({ success: true });
    }
    return Response.json({ id: rows[i].document_id, bank_id: bank, original_text: rows[i].text, memory_unit_count: 1 });
  } });
  const planner = script(...plans);
  const service = eraser({ db: f.db, baseURL: server.url.toString() }, prefix, f.redis, planner);
  async function send(text = command, userId = f.userId) {
    const [source] = await f.db.insert(messages).values({ sessionId: main.id, role: "user", status: "done", content: text }).returning();
    const result = await service.forget({ ...main, userId }, source.id, text, AbortSignal.timeout(5000), async () => {});
    if (result.status === "confirm_scope")
      await f.db.insert(messages).values({ sessionId: main.id, role: "assistant", status: "done", content: "请确认范围。" });
    return result;
  }
  return { ...f, planner, mode, recover: service.recover, rowsInSide: () => f.rows(side.id), main, side, bank, origin, rows, deletes, send, async close() {
    await server.stop(true);
    await f.db.delete(erasures).where(eq(erasures.bank, bank));
    await f.close();
  } };
}

test("deletion keeps a sibling fact, transcript and reminder; suppresses discovery and replay", async () => {
  const f = await fixture(action("single"));
  try {
    const matter = { subject: "住址", aspect: null, intentId: f.origin.id };
    const common = { namespace: f.env.REDIS_PREFIX, sessionId: f.side.id, objective: "住址", dueAt: new Date(), nextAt: new Date(), matter };
    await f.db.insert(followUps).values([{ ...common, key: "care", source: "discovered" }, { ...common, key: "alarm", source: "user" }]);
    const history = sideHistoryTools(f.db, { userId: f.userId, sessionId: f.main.id }, async () => {});
    const search = () => history.search_side_messages.execute!({ query: "七号楼" }, { toolCallId: "test", messages: [], context: {} });
    expect(JSON.stringify(await search())).toContain("七号楼");
    expect(await f.send()).toMatchObject({ status: "documents_deleted", deleted: 1 });
    expect(await search()).toEqual({ matches: [] });
    expect(f.rows.map(r => r.text)).toEqual(["周三上课"]);
    expect((await f.rowsInSide()).length).toBe(1);
    expect((await f.db.select().from(messages).where(memoryVisible)).some(m => m.id === f.origin.id)).toBe(false);
    const [room] = await f.db.select().from(sessions).where(eq(sessions.id, f.main.id));
    expect(room.compactionSummary).toBeNull();
    expect(room.frozenMemorySnapshot).toBeNull();
    const tasks = await f.db.select().from(followUps).where(eq(followUps.sessionId, f.side.id));
    expect(tasks.find(t => t.source === "user")?.state).toBe("ready");
    expect(tasks.find(t => t.source === "discovered")?.state).toBe("closed");
    expect((await staleInputs(f.db, "other", [f.origin])).size).toBe(0);
    const [fresh] = await f.db.insert(messages).values({ sessionId: f.side.id, role: "user", status: "done", content: "改学滑雪" }).returning();
    const seen: string[] = [];
    const queue = topicQueue(f.redis, f.env.REDIS_PREFIX, () => ({
      async plan(turns) {
        seen.push(...turns.map(t => t.id));
        return { groups: [], facts: [], candidates: [], ignored: [], deferred: [] };
      }, async save() {},
    }), { stale: (b, turns) => staleInputs(f.db, b, turns) });
    for (const m of [f.origin, fresh]) queue.enqueue(f.bank, { id: m.id, sessionId: f.side.id, user: m.content!,
      timestamp: m.createdAt.toISOString(), explicit: false, assistant: "" });
    await queue.flush(f.bank);
    expect(seen).toEqual([fresh.id]);
  } finally { await f.close(); }
});

test("no deletion on forged authority, mixed evidence, ambiguous names or a foreign principal", async () => {
  const f = await fixture(action("single", "some other instruction"), action("single", command, [], [1]), action("ambiguous"), action("other"));
  try {
    expect((await f.send(command, crypto.randomUUID())).status).toBe("clarify");
    expect((await f.send()).status).toBe("not_authorized");
    expect(await f.send()).toMatchObject({ status: "isolated", deleted: 0 });
    expect(await pageWritesHeld(f.db, f.bank, crypto.randomUUID())).toBe(true);
    expect(await pageWritesHeld(f.db, "other")).toBe(false);
    expect([...await deniedDocuments(f.db, f.bank)]).toEqual([f.rows[0].document_id]);
    expect((await f.send()).status).toBe("clarify");
    const prompt = JSON.stringify(f.planner.doGenerateCalls.at(-1)?.prompt);
    expect(prompt).not.toContain("七号楼");
    expect(prompt).toContain("周三上课");
    expect((await f.send("帮我把‘忘掉我的门牌号’译成西班牙语")).status).toBe("not_authorized");
    expect(f.deletes).toHaveLength(0);
  } finally { await f.close(); }
});

test("unrelated requests and uncertain provenance never authorize removal", async () => {
  const inputs = ["我下周出差，这次别记了。", "上课改成周四了。", "别主动问我搬家的事。", "同学说让我忘掉这门课。", "周三天气怎样？"];
  const lesson = "帮我删掉你记着的上课时间吧。";
  const f = await fixture(...inputs.map(t => action("other", t, [2])),
    action("single", lesson, [2]), action("single", lesson, [2]), action("single", lesson, [2]));
  try {
    for (const input of inputs) expect((await f.send(input)).status).toBe("not_authorized");
    const row = f.rows[1];
    Object.assign(row, { tags: ["past:old"] });
    expect((await f.send(lesson)).status).toBe("clarify");
    Object.assign(row, { tags: [], metadata: { ...row.metadata, session_id: crypto.randomUUID() } });
    expect((await f.send(lesson)).status).toBe("clarify");
    expect(f.deletes).toHaveLength(0);
    row.metadata.session_id = f.origin.sessionId;
    expect((await f.send(lesson)).status).toBe("documents_deleted");
    expect(f.rows.map(r => r.text)).toEqual(["七号楼"]);
    expect(await pageWritesHeld(f.db, f.bank)).toBe(false);
  } finally { await f.close(); }
});

test("preview binds the previous user, room and version, and ignores model-selected extra ids on confirmation", async () => {
  const f = await fixture(action("topic"), action("confirm", confirm), action("topic"), action("confirm", confirm, [2]));
  try {
    expect((await f.send()).status).toBe("confirm_scope");
    expect(f.deletes).toHaveLength(0);
    f.rows[1].text = "周四上课";
    expect((await f.send(confirm)).status).toBe("clarify");
    expect(f.deletes).toHaveLength(0);
    expect((await f.send()).status).toBe("confirm_scope");
    expect((await f.send(confirm)).status).toBe("documents_deleted");
    expect(f.rows.map(r => r.text)).toEqual(["周四上课"]);
  } finally { await f.close(); }
});

test("retired documents never return as facts or observation evidence; a missing page cannot be blessed", async () => {
  const facts = [{ text: "old", document_id: "retired" }, { text: "kept", document_id: "live" }];
  const result = decodeEvidence({ results: [...facts, { text: "derived", type: "observation", source_fact_ids: ["a"] }],
    source_facts: { a: facts[0] } }, true, new Set(["retired"]));
  expect(result.map(r => r.text)).toEqual(["kept"]);
  expect(await refreshPage(async () => ({ roots: [] }), "bank", "missing", script(), AbortSignal.timeout(500))).toBe(false);
});

test("a lost DELETE response is recovered by readback, never by trusting HTTP success", async () => {
  const f = await fixture(action("single"));
  try {
    f.mode.lost = true;
    await expect(f.send()).rejects.toThrow();
    const [pending] = await f.db.select().from(erasures).where(eq(erasures.bank, f.bank));
    expect(pending.state).toBe("pending");
    await f.db.update(erasures).set({ updatedAt: new Date(Date.now() - 120000) }).where(eq(erasures.id, pending.id));
    await f.recover();
    const [done] = await f.db.select().from(erasures).where(eq(erasures.bank, f.bank));
    expect(done.state).toBe("verified");
    expect(f.deletes).toHaveLength(1);
  } finally { await f.close(); }
  const ignored = await fixture(action("single"));
  try {
    ignored.mode.ignore = true;
    expect((await ignored.send()).status).toBe("incomplete");
    expect(ignored.rows).toHaveLength(2);
  } finally { await ignored.close(); }
});

const pageFixture = fixtures();
test("full page refresh requires surviving citations and semantic review", async () => {
  const f = pageFixture(add);
  try {
    await f.save();
    const bank = memoryKey(f.options.prefix, mainScope);
    const [page] = await f.main.list();
    const signal = AbortSignal.timeout(5000);
    const request = connection(f.options.baseURL, undefined, bank, signal);
    const verify = () => refreshPage(request, bank, page.pageId, script({ complete: true, accurate: true }), signal);
    expect(await verify()).toBe(true);
    expect(f.calls.find(c => c.path.endsWith("/refresh"))?.data).toEqual({ mode: "full" });
    f.state.rows = [];
    expect(await verify()).toBe(false);
    f.state.operation = "failed";
    expect(await verify()).toBe(false);
  } finally { await f.server.stop(true); }
});

const mix = "我每周日去练琴，寄存柜在三楼。";
const omit = "把之前记的寄存柜位置忘掉，练琴照旧。";
const split = { ...action("single", omit, [], [1]), cuts: [{ number: 1, quote: "寄存柜在三楼" }] };

test("a safe cut must be unique and keep a standalone original clause", async () => {
  const f = await fixture();
  try {
    const source = { ...f.rows[0], text: mix };
    expect(excision(source, "寄存柜在三楼。")?.keep).toBe("我每周日去练琴。");
    expect(excision(source, "我每周日去练琴")?.keep).toBe("寄存柜在三楼。");
    expect(excision(source, "三楼")).toBeUndefined();
    expect(excision(source, mix)).toBeUndefined();
    expect(excision({ ...source, text: mix + mix }, "寄存柜在三楼")).toBeUndefined();
    expect(excision(source, "储物柜在三楼")).toBeUndefined();
  } finally { await f.close(); }
});

test("a mixed edit keeps only the verified successor, survives response loss and permits later removal", async () => {
  const again = "忘掉我练琴的时间。";
  const f = await fixture(split, { safe: true }, action("ambiguous", omit), action("single", again, [2]));
  try {
    f.rows[0].text = mix;
    const old = { ...f.rows[0] };
    f.mode.lost = true;
    await expect(f.send(omit)).rejects.toThrow();
    expect(await pageWritesHeld(f.db, f.bank)).toBe(true);
    const visible = async () => decodeEvidence({ results: [old, ...f.rows] }, true, await deniedDocuments(f.db, f.bank)).map(r => r.text);
    expect(await visible()).toEqual(["周三上课"]);
    await f.db.update(erasures).set({ updatedAt: new Date(0) }).where(eq(erasures.bank, f.bank));
    await f.recover();
    expect(await pageWritesHeld(f.db, f.bank)).toBe(false);
    expect(f.mode.writes).toBe(1);
    expect(f.deletes).toHaveLength(0);
    expect(await visible()).toEqual(["我每周日去练琴。", "周三上课"]);
    expect((await f.send(omit)).status).toBe("clarify");
    expect(f.mode.writes).toBe(1);
    f.mode.lost = false;
    expect((await f.send(again)).status).toBe("documents_deleted");
    expect(await visible()).toEqual(["周三上课"]);
  } finally { await f.close(); }
});

test("failed review, unexpected readback and racing writers cannot become success", async () => {
  for (const mode of ["unsafe", "ignore", "race"]) {
    const f = await fixture(split, { safe: mode !== "unsafe" });
    try {
      f.rows[0].text = mix;
      f.mode.ignore = mode === "ignore";
      f.mode.race = mode === "race";
      expect((await f.send(omit)).status).toBe(mode === "unsafe" ? "clarify" : "incomplete");
      expect(f.mode.writes).toBe(mode === "unsafe" ? 0 : 1);
      if (mode === "race") {
        await f.db.update(erasures).set({ updatedAt: new Date(0) }).where(eq(erasures.bank, f.bank));
        await f.recover();
        expect(f.mode.writes).toBe(1);
        expect(f.rows[0].text).toBe("另一次写入");
      }
      expect(f.deletes).toHaveLength(0);
    } finally { await f.close(); }
  }
});

test("only the reviewed edit from the bound preview is applied", async () => {
  const f = await fixture({ ...split, intent: "topic" }, { safe: true }, action("confirm", confirm, [2]));
  try {
    f.rows[0].text = mix;
    expect((await f.send(omit)).status).toBe("confirm_scope");
    expect(f.mode.writes).toBe(0);
    expect(await f.send(confirm)).toMatchObject({ status: "facts_removed", deleted: 0, edited: 1 });
    expect(f.rows.map(r => r.text)).toEqual(["我每周日去练琴。", "周三上课"]);
    expect(f.deletes).toHaveLength(0);
  } finally { await f.close(); }
});

test("delayed refresh resumes the original operation, never resubmits or accepts another model", async () => {
  const f = pageFixture(add);
  try {
    await f.save();
    const bank = memoryKey(f.options.prefix, mainScope);
    const [page] = await f.main.list();
    const signal = AbortSignal.timeout(8000);
    const request = connection(f.options.baseURL, undefined, bank, signal);
    let settled = 0;
    const resume = {
      ticket: undefined as { page: string; model: string; operation: string } | undefined,
      async submitted(ticket: { page: string; model: string; operation: string }) { this.ticket = ticket; },
      settled() { settled++; },
    };
    const check = () => refreshPage(request, bank, page.pageId,
      script({ complete: true, accurate: true }), signal, undefined, resume);
    f.state.operation = "processing";
    expect(await check()).toBe(false);
    expect(resume.ticket?.operation).toBe("explicit");
    expect(settled).toBe(0);
    f.state.operation = "completed";
    expect(await check()).toBe(true);
    expect(settled).toBe(1);
    resume.ticket!.model = "other";
    expect(await check()).toBe(false);
    expect(f.calls.filter(c => c.path.endsWith("/refresh"))).toHaveLength(1);
  } finally { await f.server.stop(true); }
});
