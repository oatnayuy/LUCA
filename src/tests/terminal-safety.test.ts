import { test, expect } from "bun:test";
import { erasures, sessions } from "../db/schema";
import { eq } from "drizzle-orm";
import { memoryKey } from "../memory/scope";
import { separateCorrection } from "../memory/forget";
import { script } from "./memoryPagesFixture";
import { call, modelStream, finish, MockLanguageModelV4 } from "./model";
import { gatewayFixture, main } from "./gatewayFixture";
import { memoryPageTurn } from "../memory/pages/tools";
import { fixtures, add } from "./memoryPagesFixture";
const fixture = fixtures();

test("a normal query cannot stage a durable topic even on a bad model call", async () => {
  const pages = fixture(add);
  try {
    const turn = memoryPageTurn(pages.main, { text: "之前的作息是什么？", signal: AbortSignal.timeout(2000) });
    await turn.tools.request_memory.execute!({ goal: "organize" }, { messages: [], toolCallId: "bad", context: {} });
    expect(turn.goal).toBeUndefined();
  } finally { await pages.server.stop(true); }
});

test("a retrieval crossing an erasure never reaches another model step or a durable tool pair", async () => {
  const model = new MockLanguageModelV4({ doStream: [
    modelStream(call("recall_memory", { query: "entrance" }), finish("tool-calls")),
  ] });
  const memory = {
    async recall() { return "opaque-entrance"; }, async getSnapshot() { return ""; },
    async forget() {}, async flush() {}, ingestTurnAsync() {},
  };
  const f = await gatewayFixture(model, memory, undefined, 5);
  const [room] = await f.db.insert(sessions).values({ userId: f.userId, scopeType: "side", scopeId: "test" }).returning();
  const bank = memoryKey(f.env.REDIS_PREFIX, room);
  memory.recall = async () => {
    const [turn] = await f.rows(room.id);
    await f.db.insert(erasures).values({ id: turn.id, bank, session: room.id, state: "verified",
      through: turn.seq, version: "fixture", targets: [], pages: [] });
    return "opaque-entrance";
  };
  try {
    const raw = await (await f.post("/chat/stream", { scope: { scopeType: "side", scopeId: "test" }, text: "查查入口" })).text();
    expect(raw).toContain("event: failed");
    expect(model.doStreamCalls).toHaveLength(1);
    expect(JSON.stringify((await f.rows(room.id)).map(r => [r.content, r.toolCalls]))).not.toContain("opaque-entrance");
  } finally { await f.db.delete(erasures).where(eq(erasures.bank, bank)); await f.close(); }
});

test("independent corrections require a unique original clause and separate audit", async () => {
  const correction = "会议改到周日", permission = "请记录变化", text = "删除旧地址。" + correction + "，" + permission;
  const check = (value: string, safe: boolean) => separateCorrection(script({ correction: value, permission, independent: true },
    { safe }), AbortSignal.timeout(2000), text, ["旧地址"]);
  expect(await check("会议改到周一", true)).toBe("");
  expect(await check(correction, false)).toBe("");
  expect(await check(correction, true)).toBe(correction);
});

test("provider length never accepts the staged write", async () => {
  const pages = fixture(add);
  const model = new MockLanguageModelV4({ doStream: [
    modelStream(call("request_memory", { goal: "remember" }), finish("tool-calls")),
    modelStream({ type: "text-start", id: "a" }, { type: "text-delta", id: "a", delta: "未完" },
      { type: "text-end", id: "a" }, { ...finish(), finishReason: { unified: "length", raw: "length" } } as ReturnType<typeof finish>),
  ] });
  const f = await gatewayFixture(model, undefined, undefined, 5, { memoryPages: pages.pages });
  try {
    const body = await (await f.post("/chat/stream", { scope: main, text: "请记住我喜欢桂花茶，写一段游记。" })).text();
    expect(body).toContain("event: failed");
    expect(body).not.toContain("accepted");
    expect((await f.rows(JSON.parse(body.split("data: ")[1].split("\n")[0]).sessionId)).at(-1)?.status).toBe("interrupted");
  } finally { await f.close(); await pages.server.stop(true); }
});

test("rejected page proposals must not instruct the next model step to promise an inbox result", async () => {
  const pages = fixture(add);
  const model = new MockLanguageModelV4({ doStream: [
    modelStream(call("request_memory", { goal: "organize" }), finish("tool-calls")),
    modelStream(finish()),
  ] });
  const f = await gatewayFixture(model, undefined, undefined, 5, { memoryPages: pages.pages });
  try {
    const stream = await f.post("/chat/stream", { scope: main, text: "查询我的读书时间？" });
    expect(await stream.text()).not.toContain("accepted");
    const prompt = JSON.stringify(model.doStreamCalls[1]);
    expect(prompt).toContain("No memory request was submitted");
    expect(prompt).not.toContain("The request is staged only");
  } finally { await f.close(); await pages.server.stop(true); }
});
