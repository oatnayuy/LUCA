import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sessions } from "../db/schema";
import { createHonchoMemory } from "../memory/honcho";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { MockLanguageModelV4, reply } from "./model";

test("Honcho v3 adapter exposes private memory only to main and isolates side histories", async () => {
  const privateFact = "[PRIVATE] confidential-example-441";
  const unsafeSide = "side-A-only private room text";
  const profile = { tone: "neutral", detail: "concise", formatting: "bullets" };
  const writes = new Map<string, Array<{ content: string; peer_id: string; metadata: { scopeType: string } }>>();
  const configurations = new Map<string, object>();
  let sanitized = "";
  let extractionQuery = "";
  let malicious = false;
  const sideCalls: Array<{ observer: string; observed: string; session: string; request: string }> = [];
  const honchoServer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = request.method === "POST" ? await request.json() : undefined;
      if (path === "/v3/workspaces" || path.endsWith("/peers")) {
        if (body.configuration) configurations.set(body.id, body.configuration);
        return Response.json({ id: body.id });
      }
      if (path.endsWith("/sessions")) {
        if (body.configuration) configurations.set(body.id, body.configuration);
        return Response.json({ id: body.id, metadata: body.metadata, configuration: body.configuration });
      }
      const messageRoute = path.match(/\/sessions\/([^/]+)\/messages$/);
      if (messageRoute) {
        const id = messageRoute[1];
        writes.set(id, [...(writes.get(id) ?? []), ...body.messages]);
        return Response.json(body.messages);
      }
      const context = path.match(/\/peers\/(user-[^/]+)\/context$/);
      if (context) {
        const content = [...writes.values()].flat().find((row) => row.peer_id === context[1]);
        return Response.json({ peer_id: context[1], target_id: context[1], representation: content?.content });
      }
      if (path.endsWith("/conclusions")) {
        const [conclusion] = body.conclusions;
        expect(conclusion.observer_id).toStartWith("profile-");
        expect(conclusion.session_id).toStartWith("public-profile-");
        sanitized = conclusion.content;
        return Response.json([]);
      }
      if (/\/peers\/user-[^/]+\/chat$/.test(path)) {
        if (!sanitized) extractionQuery = body.query;
        return Response.json({ content: JSON.stringify(profile) });
      }
      if (path.endsWith("/conclusions/list")) {
        const { observer_id: observer, observed_id: observed, session_id: session } = body.filters;
        sideCalls.push({ observer, observed, session, request: JSON.stringify(body) });
        const content = malicious ? JSON.stringify({ ...profile, detail: privateFact }) : sanitized;
        return Response.json({ items: content ? [{ content }] : [], page: 1, size: 1, pages: 1, total: Number(Boolean(content)) });
      }
      return new Response(null, { status: 404 });
    },
  });

  const memory = createHonchoMemory({ workspaceId: "test-workspace", apiKey: "fixture", baseURL: honchoServer.url.origin });
  const model = new MockLanguageModelV4({ async doStream() { return reply("okay"); } });
  const fixture = await gatewayFixture(model, memory);
  const [session] = await fixture.db.insert(sessions).values({
    userId: fixture.userId, scopeType: "main", scopeId: "default",
  }).returning();
  try {
    memory.ingestTurnAsync(session, privateFact, "Understood");
    for (let i = 0; !sanitized && i < 200; i++) await Bun.sleep(10);
    expect(JSON.parse(sanitized)).toEqual(profile);
    expect(extractionQuery).toContain(privateFact);
    expect(sanitized).not.toContain(privateFact);

    async function chat(scope: object, text: string) {
      const stream = sse(await fixture.post("/chat/stream", { scope, text }));
      const ready = (await stream.next("ready")).data;
      await stream.next("done");
      await stream.close();
      return ready.sessionId as string;
    }

    const mainId = await chat(main, "Main conversation");
    await memory.drain();
    const listsBeforeSide = sideCalls.length;
    const sideA = await chat({ scopeType: "side", scopeId: "room-a" }, unsafeSide);
    const sideB = await chat({ scopeType: "side", scopeId: "room-b" }, "Side B input");
    malicious = true;
    const sideC = await chat({ scopeType: "side", scopeId: "room-c" }, "Side C input");

    expect(mainId).toBe(session.id);
    expect(new Set([mainId, sideA, sideB, sideC]).size).toBe(4);
    const [mainPrompt, sideAPrompt, sideBPrompt, sideCPrompt] = model.doStreamCalls.map(({ prompt }) => JSON.stringify(prompt));
    expect(mainPrompt).toContain(privateFact);
    for (const prompt of [sideAPrompt, sideBPrompt, sideCPrompt]) expect(prompt).not.toContain(privateFact);
    expect(sideBPrompt).toContain("bullets");
    expect(sideBPrompt).not.toContain(unsafeSide);
    expect(sideCPrompt).not.toContain("bullets");
    expect(sideCalls.length - listsBeforeSide).toBe(3);
    for (const { observer, observed, session, request } of sideCalls) {
      expect(observer).toStartWith("profile-");
      expect(observed).toBe(observer);
      expect(session).toBe(observer.replace(/^profile-/, "public-profile-"));
      expect(request).not.toContain(privateFact);
    }

    await memory.flush(session, []);
    await memory.flush({ id: sideA, userId: fixture.userId, scopeType: "side" }, []);
    expect(writes.get(sideA)?.[0].metadata.scopeType).toBe("side");
    expect(writes.get(sideA)?.[0].peer_id).toBe(`side-${sideA}`);
    expect(writes.get(mainId)?.map(({ content }) => content)).not.toContain(unsafeSide);
    expect(configurations.get("lucabot-assistant")).toEqual({ observe_me: false });
    expect(configurations.get(sideA)).toEqual({ reasoning: { enabled: false } });
    expect((await fixture.db.select().from(sessions).where(eq(sessions.userId, fixture.userId)))).toHaveLength(4);
  } finally {
    await fixture.close();
    await memory.drain();
    await honchoServer.stop(true);
  }
}, 12_000);

test("Honcho snapshots tolerate missing profiles and timeouts, and flush does not duplicate turns", async () => {
  let mode = "ok";
  let appended = 0;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (mode === "timeout") await Bun.sleep(200);
    if (mode !== "ok") return new Response(null, { status: 404 });
    const path = new URL(request.url).pathname;
    if (path.endsWith("/messages")) {
      const body = await request.json();
      appended += body.messages.length;
      return Response.json(body.messages);
    }
    if (path.endsWith("/chat")) return Response.json({ content: null });
    if (path.endsWith("/context")) return Response.json({ representation: "memory" });
    if (path.endsWith("/conclusions/list")) return new Response(null, { status: 404 });
    const body = request.method === "POST" ? await request.json() : {};
    return Response.json({ id: body.id });
  } });
  try {
    const memory = createHonchoMemory({ workspaceId: "fixture", baseURL: server.url.origin,
      apiKey: "fixture", timeout: 40 });
    const scope = { id: crypto.randomUUID(), userId: "fixture", scopeType: "main" as const };
    memory.ingestTurnAsync(scope, "original", "answer");
    await memory.flush(scope, [{ role: "user", content: "original" }]);
    await memory.flush(scope, [{ role: "assistant", content: "answer" }]);
    expect(appended).toBe(2);
    expect(await memory.getSnapshot("new", "side")).toBe("");
    mode = "missing";
    expect(await memory.getSnapshot("new", "main")).toBe("");
    mode = "timeout";
    for (const type of ["main", "side"] as const) expect(await memory.getSnapshot("slow", type)).toBe("");
  } finally {
    await server.stop(true);
  }
});

test("slow or failed profile inference leaves raw writes independent and repeated profiles converge", async () => {
  const scope = { userId: "fixture", id: crypto.randomUUID(), scopeType: "main" as const };
  const current = JSON.stringify({ tone: "neutral", detail: "concise", formatting: "bullets" });
  const former = JSON.stringify({ tone: "formal", detail: "detailed", formatting: "paragraphs" });
  let entries = [{ id: "broken", content: "not a profile" }, { id: "older", content: former }];
  let chats = 0, appended = 0, creates = 0;
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = request.method === "POST" ? await request.json() : {};
    if (path.endsWith("/messages")) {
      appended += body.messages.length;
      return Response.json(body.messages);
    }
    if (path.endsWith("/chat")) {
      expect(body.session_id).toBe(scope.id);
      if (++chats === 1) {
        started.resolve();
        await resume.promise;
        return new Response(null, { status: 504 });
      }
      return Response.json({ content: current });
    }
    if (path.endsWith("/conclusions/list")) {
      return Response.json({ items: entries, total: entries.length, page: 1, size: 50, pages: 1 });
    }
    if (path.endsWith("/conclusions")) {
      const row = { id: String(++creates), content: body.conclusions[0].content };
      entries.unshift(row);
      return Response.json([row]);
    }
    if (request.method === "DELETE") {
      entries = entries.filter(row => row.id !== path.split("/").at(-1));
      return new Response(null, { status: 204 });
    }
    return Response.json({ id: body.id });
  } });
  const memory = createHonchoMemory({ baseURL: server.url.origin, workspaceId: "fixture", apiKey: "fixture" });
  try {
    expect(await memory.getSnapshot(scope.userId, "side")).toBe(former);
    memory.ingestTurnAsync(scope, "one", "reply");
    await started.promise;
    memory.ingestTurnAsync(scope, "two", "reply");
    await memory.flush(scope, []);
    expect(appended).toBe(4);
    expect(chats).toBe(1);
    resume.resolve();
    await memory.drain();
    await memory.refreshProfile(scope);
    expect(chats).toBe(3);
    expect(creates).toBe(1);
    expect(entries.map(row => row.content)).toEqual([current]);
    expect(await memory.getSnapshot(scope.userId, "side")).toBe(current);
  } finally {
    resume.resolve();
    await memory.drain();
    await server.stop(true);
  }
});
