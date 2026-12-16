import { expect, test } from "bun:test";
import { atomicUnits } from "../context/assembler";
import { messages, sessions } from "../db/schema";
import { dreamConfig } from "../memory/dreaming/config";
import { compile, propose, recoverOmissions } from "../memory/dreaming/plan";
import { sourceOrder } from "../memory/dreaming/sources";
import { noMemoryReply, publicMemory } from "../memory/evidence";
import { renderRecall } from "../memory/hindsight/evidence";
import { topicBank } from "../memory/hindsight/store";
import { retentionPolicy } from "../memory/retention";
import { decideTopics } from "../memory/topics";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { call, finish, generated, MockLanguageModelV4, modelStream, reply } from "./model";

test("a standalone recall miss never sends an empty record back to the model, including a failed lookup", async () => {
  const query = "我之前选的是哪种装订方式？";
  const model = new MockLanguageModelV4({ doStream: [
    modelStream(call("recall_memory", { query }), finish("tool-calls")),
    modelStream(call("recall_memory", { query }), finish("tool-calls")),
    reply("未经证实的内容"),
  ] });
  let calls = 0;
  const f = await gatewayFixture(model, {
    async getSnapshot() { return ""; }, async flush() {}, ingestTurnAsync() {},
    async recall() { if (++calls === 1) return "  "; throw new Error("offline"); },
  }, undefined, 10);
  try {
    for (let i = 1; i <= 2; i++) {
      const stream = sse(await f.post("/chat/stream", { scope: main, text: query }));
      const { sessionId } = (await stream.next("ready")).data;
      const frame = await stream.next("delta");
      expect(JSON.stringify(frame.data)).toContain(noMemoryReply(query));
      await stream.next("done");
      await stream.close();
      const rows = await f.rows(sessionId);
      atomicUnits(rows);
      expect(rows.at(-1)?.content).toBe(noMemoryReply(query));
      expect(rows.at(-2)?.content).toContain("no_evidence");
      expect(model.doStreamCalls).toHaveLength(i);
    }
  } finally { await f.close(); }
}, 10000);

test("a miss never erases evidence from another tool or a previous step", async () => {
  const lookup = (query: string) => call("recall_memory", { query });
  const answer = "架号是 E26，其他记录无法核实。";
  const model = new MockLanguageModelV4({ doStream: [
    modelStream(lookup("架号"), finish("tool-calls")),
    modelStream(lookup("位置"), finish("tool-calls")),
    reply(answer),
    modelStream(lookup("位置"), call("quick_ping", {}), finish("tool-calls")),
    reply("检查通过，位置无法核实。"),
  ] });
  const f = await gatewayFixture(model, {
    async getSnapshot() { return "〔序3〕工具清单"; }, async flush() {}, ingestTurnAsync() {},
    async recall(_scope, query) { return query === "架号" ? "架号是 E26（序10）" : ""; },
  }, undefined, 10);
  try {
    for (const [text, expected] of [["查一下架号、位置。", answer], ["检查工具，顺便查位置。", "检查通过，位置无法核实。"]]) {
      const stream = sse(await f.post("/chat/stream", { scope: main, text }));
      const { sessionId } = (await stream.next("ready")).data;
      await stream.next("done");
      await stream.close();
      const rows = await f.rows(sessionId);
      atomicUnits(rows);
      expect(rows.at(-1)?.content).toBe(expected);
      expect(rows.map(row => row.content).join(" ")).not.toContain("序10");
    }
    expect(model.doStreamCalls).toHaveLength(5);
    const reminders = model.doStreamCalls.map(c => c.prompt.some(m =>
      m.role === "system" && m.content.includes("partial selection")));
    expect(reminders).toEqual([false, true, true, false, false]);
    const priorLookup = model.doStreamCalls.map(c => c.prompt.some(m =>
      m.role === "user" && JSON.stringify(m.content).includes("<turn_context>")));
    expect(priorLookup).toEqual([false, false, false, true, true]);
    // An old match has the same coverage limits as a fresh one.
    for (const i of [1, 3]) {
      const evidence = model.doStreamCalls[i].prompt.flatMap(m => m.role === "tool" ? m.content : [])
        .find(t => t.type === "tool-result" && t.toolName === "recall_memory");
      expect(evidence).toMatchObject({ output: { type: "json", value: {
        coverage: "partial", can_rule_out_other_records: false,
      } } });
      expect(JSON.stringify(evidence)).toContain("E26");
    }
    const prompt = JSON.stringify(model.doStreamCalls[1].prompt);
    expect(prompt).toContain("E26");
    expect(prompt).not.toMatch(/序3|序10/);
  } finally { await f.close(); }
}, 10000);

test("a scoped source ordinal follows database order, including ties and old messages", async () => {
  const f = await gatewayFixture(new MockLanguageModelV4());
  try {
    const [a,b] = await f.db.insert(sessions).values([
      { userId: f.userId, scopeType: "main", scopeId: "default" },
      { userId: f.userId, scopeType: "side", scopeId: "another" },
    ]).returning();
    const time = new Date();
    const rows = await f.db.insert(messages).values([a,b,a,a].map(({ id }, i) => ({
      sessionId: id, role: i === 2 ? "assistant" as const : "user" as const,
      status: "done" as const, createdAt: time, isCompacted: !i, content: "x",
    }))).returning();
    const positions = await sourceOrder(f.db)(rows.slice(1).reverse());
    expect(positions.get(rows[3].id)?.ordinal).toBe(2);
    expect(positions.get(rows[1].id)?.ordinal).toBe(1);
    expect(positions.has(rows[2].id)).toBe(false);
  } finally { await f.close(); }
});

test("online extraction and both repairs share one retention rule and respect the source review", async () => {
  const timestamp = new Date().toISOString();
  const request = "推荐几个配色吧，我还没选好。";
  const known = "展会定在六月。";
  const pending = "展会的地点尚未确定。";
  const turns = [request, known + pending].map((user, i) => ({
    id: String(i), user, sessionId: "s", timestamp, assistant: "", explicit: false,
  }));
  const topic = { id: "topic:1", title: "展会", scope: "展会筹备" };
  const review = { now: new Date(), topics: [topic],
    sources: turns.map(t => ({ ...t, text: t.user, unassigned: t.id === "0" })),
    facts: [{ id: "f", source: "1", text: known, time: timestamp, document: "d", topic: topic.id }] };
  const response = (value: unknown) => generated({ type: "text", text: JSON.stringify(value) });
  const model = new MockLanguageModelV4({ doGenerate: [
    response({ communication: [], ignore: [1], defer: [], groups: [{ target: 1, ...topic,
      facts: [known, pending].map(text => ({ turn: 2, text, entities: [] })) }] }),
    response({ ownership: [], edits: [request, pending].map((text, i) => ({
      op: "add", fact: 0, topic: 1, title: "", scope: "", support: [i + 1], text,
    })) }),
    response({ sources: [{ source: 1, disposition: "ignore", facts: [] }] }),
  ] });
  const online = await decideTopics(model, turns, [], [topic]);
  expect(online.ignored).toEqual(["0"]);
  expect(online.groups[0].facts.map(f => f.text)).toEqual([known, pending]);
  const policy = dreamConfig.parse({}).deep;
  const changes = compile(review, policy, await propose(model, review, policy, 2000)).changes;
  expect(changes).toEqual([expect.objectContaining({ kind: "add", text: pending, topic: topic.id })]);
  expect(model.doGenerateCalls).toHaveLength(3);
  for (const { prompt } of model.doGenerateCalls) {
    expect(prompt.find(m => m.role === "system")?.content).toContain(retentionPolicy);
  }
});

test("unassigned statements can restore a pending decision only with original evidence", async () => {
  const text = "我还没决定是否续租工作室。";
  const review = { topics: [], facts: [], now: new Date(), sources: [text, "嗯"].map((text,i) => ({
    id: String(i), text, sessionId: "s", timestamp: new Date().toISOString(), unassigned: true,
  })) };
  const candidate = { text, topic: 0, title: "工作室续租", scope: "租约" };
  const response = (value: string) => generated({ type: "text", text: JSON.stringify({ sources: [
    { source: 1, disposition: "keep", facts: [{ ...candidate, text: value }] },
    { source: 2, disposition: "ignore", facts: [] },
  ] }) });
  const model = new MockLanguageModelV4({ doGenerate: [response(text), response("已经决定续租")] });
  const edits = await recoverOmissions(model, review, [], 2000);
  const changes = compile(review, dreamConfig.parse({}).deep, edits).changes;
  expect(changes.map(c => c.kind)).toEqual(["page","add"]);
  expect(changes[1]).toMatchObject({ text, source: { id: "0" } });
  await expect(recoverOmissions(model, review, [], 2000)).rejects.toThrow("Ungrounded");
  expect(await recoverOmissions(model, { ...review, incompleteSources: new Set(["0","1"]) }, [], 2000)).toEqual([]);
});

test("order metadata stays out of notes, evidence, summaries and historical fragments", async () => {
  const tag = "topic:" + crypto.randomUUID();
  const text = "〔序13〕A-17 是架号，顺序 23 不变。";
  expect(publicMemory(text)).toBe("A-17 是架号，顺序 23 不变。");
  expect(publicMemory("（序10）工序2 使用 220V【序１４】")).toBe("工序2 使用 220V");
  expect(publicMemory("- 序21：架号 E26，顺序 23 保持不变。")).toBe("- 架号 E26，顺序 23 保持不变。");
  expect(publicMemory("计划（第 2 版）定于 3 月 8 日。")).toBe("计划（第 2 版）定于 3 月 8 日。");
  const data = { results: [{ type: "observation", text, tags: [tag], source_fact_ids: ["a"], entities: ["架号","顺序"] }],
    source_facts: { a: { text: "〔序14〕架号和顺序" } } };
  expect(renderRecall("架号和顺序",data)).not.toContain("〔序");
  const page = { id: "page", name: "〔序2〕索引", body: text, snippet: text, tags: [tag] };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/tree")) return Response.json({ roots: [page] });
    if (path.endsWith("/search")) return Response.json({ results: [page] });
    return Response.json(page);
  } });
  try {
    const store = topicBank(server.url.origin, undefined, "test", 2000, { pageMode: "current", compactPageChars: 400, pageTokens: 360 });
    const [hit] = await store.searchNotes("架号", [tag], new AbortController().signal);
    expect(JSON.stringify([hit, await hit.read(), await store.maintenance.body(tag)])).not.toContain("〔序");
    expect((await hit.read())?.body).toContain("A-17");
  } finally { await server.stop(true); }
});
