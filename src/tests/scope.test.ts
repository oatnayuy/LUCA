import { testTopicStore, pageRoutes, topicModel } from "./topicFixture";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sessions } from "../db/schema";
import { createHindsightMemory, hindsightBank } from "../memory/hindsight";
import { replyStyleKey } from "../memory/scope";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { MockLanguageModelV4, reply } from "./model";

const topicStore = testTopicStore();

const profile = JSON.stringify({ tone: "neutral", detail: "concise", formatting: "bullets" });
const scope = { id: "main", userId: "fixture", scopeType: "main" as const };

test("same-account recall is shared while chat history and initial Side style stay local", async () => {
  const privateFact = "[PRIVATE] confidential-example-441";
  const unsafeSide = "side-A-only private room text";
  const prefix = crypto.randomUUID();
  const writes = new Map<string, string[]>();
  const reads: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const page = pageRoutes(request);
    if (page) return page;
    const path = new URL(request.url).pathname;
    const bank = path.split("/")[4];
    const texts = writes.get(bank) ?? [];
    if (path.endsWith("/recall")) {
      reads.push(bank);
      return Response.json({ results: texts.map(text => ({ text })) });
    }
    const { items } = await request.json();
    writes.set(bank, [...texts, ...items.map((i: { content: string }) => i.content)]);
    return Response.json({ success: true });
  } });
  const extraction = topicModel((_, text) => text === privateFact ? JSON.parse(profile) : undefined);
  const memory = createHindsightMemory({ prefix, baseURL: server.url.origin, model: extraction, redis: topicStore });
  const model = new MockLanguageModelV4({ async doStream() { return reply("okay"); } });
  const fixture = await gatewayFixture(model, memory);
  const [session] = await fixture.db.insert(sessions).values({
    userId: fixture.userId, scopeType: "main", scopeId: "default",
  }).returning();
  try {
    memory.ingestTurnAsync(session, privateFact, "Understood");
    await memory.drain();
    const key = replyStyleKey(prefix, fixture.userId);
    expect(await topicStore.get(key)).toBe(profile);
    expect(JSON.stringify(extraction.doGenerateCalls[0].prompt)).toContain(privateFact);

    async function chat(scope: object, text: string) {
      const stream = sse(await fixture.post("/chat/stream", { scope, text }));
      const ready = (await stream.next("ready")).data;
      await stream.next("done");
      await stream.close();
      await memory.drain();
      return ready.sessionId as string;
    }

    const mainId = await chat(main, "Main conversation");
    const sideA = await chat({ scopeType: "side", scopeId: "room-a" }, unsafeSide);
    const sideB = await chat({ scopeType: "side", scopeId: "room-b" }, "Side B input");
    await topicStore.set(key, JSON.stringify({ ...JSON.parse(profile), detail: privateFact }));
    const sideC = await chat({ scopeType: "side", scopeId: "room-c" }, "Side C input");

    expect(mainId).toBe(session.id);
    expect(new Set([mainId, sideA, sideB, sideC]).size).toBe(4);
    const [mainPrompt, sideAPrompt, sideBPrompt, sideCPrompt] = model.doStreamCalls.map(({ prompt }) => JSON.stringify(prompt));
    expect(mainPrompt).toContain(privateFact);
    for (const prompt of [sideAPrompt, sideBPrompt, sideCPrompt]) expect(prompt).not.toContain(privateFact);
    expect(sideBPrompt).toContain("bullets");
    expect(sideBPrompt).not.toContain(unsafeSide);
    expect(sideCPrompt).not.toContain("bullets");
    const mainBank = hindsightBank(prefix, session);
    expect(reads).toEqual([mainBank]);
    const expected = ["Style change", privateFact, "Main conversation", unsafeSide, "Side B input", "Side C input"];
    expect(writes.get(mainBank)).toEqual(expected);
    expect(writes.size).toBe(1);
    expect(extraction.doGenerateCalls).toHaveLength(5);
    for (const [id, text] of [[sideA, unsafeSide], [sideB, "Side B input"], [sideC, "Side C input"]]) {
      const side = { id, userId: fixture.userId, scopeType: "side" as const };
      expect(hindsightBank(prefix, side)).toBe(mainBank);
      expect(await memory.recall(side, "history")).toBe(expected.join("\n"));
      expect((await fixture.rows(id)).filter(row => row.role === "user").map(row => row.content)).toEqual([expect.stringContaining(text)]);
    }
    expect(await memory.recall({ ...session, userId: "unrelated" }, "history")).toBe("");
    expect((await fixture.db.select().from(sessions).where(eq(sessions.userId, fixture.userId)))).toHaveLength(4);
  } finally {
    await fixture.close();
    await memory.drain();
    await server.stop(true);
  }
}, 12_000);

test("Hindsight snapshots tolerate missing styles and timeouts, and flush does not duplicate turns", async () => {
  let slow = false, appended = 0;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (slow) await Bun.sleep(2500);
    const page = pageRoutes(request);
    if (page) return page;
    if (new URL(request.url).pathname.endsWith("/recall")) {
      return slow ? Response.json({ results: [{ text: "late" }] }) : new Response(null, { status: 404 });
    }
    appended += (await request.json()).items.length;
    return Response.json({ success: true });
  } });
  try {
    const memory = createHindsightMemory({ prefix: "test", baseURL: server.url.origin,
      redis: { ...topicStore, async get() { if (!slow) return null; await Bun.sleep(2500); return profile; } },
      model: topicModel() });
    memory.ingestTurnAsync(scope, "original", "answer");
    await memory.flush(scope);
    await memory.flush(scope);
    await memory.drain();
    expect(appended).toBe(1);
    expect(await memory.getSnapshot("new", "side")).toBe("");
    expect(await memory.getSnapshot("new", "main")).toBe("");
    slow = true;
    expect(await Promise.all([memory.getSnapshot("slow", "main"), memory.getSnapshot("slow", "side")])).toEqual(["", ""]);
  } finally { await server.stop(true); }
});

test("a failed topic write publishes no style and a retry uses the same validated plan", async () => {
  const prefix = crypto.randomUUID();
  let attempts = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const page = pageRoutes(request);
    if (page) return page;
    if (++attempts === 1) return new Response(null, { status: 503 });
    return Response.json({ success: true });
  } });
  const model = topicModel(() => JSON.parse(profile));
  const memory = createHindsightMemory({ prefix, baseURL: server.url.origin, model, redis: topicStore });
  try {
    memory.ingestTurnAsync(scope, "Reply briefly. Private ID P345", "reply");
    await memory.flush(scope);
    expect(await memory.getSnapshot(scope.userId, "side")).toBe("");
    await memory.flush(scope);
    expect(await memory.getSnapshot(scope.userId, "side")).toBe(profile);
    expect(attempts).toBe(2);
    expect(model.doGenerateCalls).toHaveLength(1);
  } finally { await server.stop(true); }
});
