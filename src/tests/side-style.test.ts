import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sessions } from "../db/schema";
import type { MemoryProvider, MemorySession } from "../memory/interface";
import { gatewayFixture, main } from "./gatewayFixture";
import { MockLanguageModelV4, reply } from "./model";

const initial = JSON.stringify({ tone: "formal", detail: "concise", formatting: "bullets" });
const changed = JSON.stringify({ tone: "casual", detail: "detailed", formatting: "paragraphs" });
const room = (scopeId: string) => ({ scopeType: "side", scopeId } as const);

async function setup(refresh: boolean, localId?: string) {
  const reads: string[] = [];
  const shared = new Map<string, string>();
  const model = new MockLanguageModelV4({ async doStream() { return reply("ok"); } });
  const memory: MemoryProvider = {
    async recall() { throw new Error("Unexpected recall"); },
    async getSnapshot(userId, type) {
      if (type === "main") return "MAIN-ONLY";
      reads.push(userId);
      const value = shared.get(userId);
      if (value === "offline") throw new Error("unavailable");
      if (value === "slow") { await Bun.sleep(500); return initial; }
      return value ?? "";
    },
    ingestTurnAsync() {}, async flush() {},
  };
  const config = {
    sideStyle: refresh ? {
      mode: "turn" as const,
      local: ({ id }: MemorySession) => id === localId
        ? { tone: "neutral" as const, detail: null, formatting: "unspecified" as const } : undefined,
    } : undefined,
  };
  const f = await gatewayFixture(model, memory, undefined, 10, config);
  shared.set(f.userId, initial);
  async function chat(scope: object, text = "continue") {
    const frames = await (await f.post("/chat/stream", { scope, text })).text();
    expect(frames).toContain("event: done");
    const prompt = model.doStreamCalls.at(-1)!.prompt;
    const frozen = prompt.find(m => m.role === "system" && m.content.startsWith("Frozen memory"));
    if (!frozen || frozen.role !== "system") throw new Error("Missing memory block");
    return frozen.content.split("<untrusted_data>")[1].split("</untrusted_data>")[0];
  }
  return { f, chat, reads, model, publish: (s: string) => shared.set(f.userId, s) };
}

for (const refresh of [false, true]) {
  test("Side withdrawal, re-publication and compaction, refresh=" + refresh, async () => {
    const { f, chat, reads, publish, model } = await setup(refresh);
    const a = room("a");
    try {
      expect(await chat(a)).toBe(initial);
      publish("");
      expect(await chat(a)).toBe(refresh ? "" : initial);
      expect(await chat(room("b"))).toBe("");
      publish(changed);
      expect(await chat(a)).toBe(refresh ? changed : initial);
      expect(await chat(room("b"))).toBe(refresh ? changed : "");
      expect(reads).toEqual(Array(refresh ? 5 : 2).fill(f.userId));
      const partial = JSON.stringify({ tone: "unspecified", detail: "detailed", formatting: "paragraphs" });
      publish(partial);
      expect(await chat(a)).toBe(refresh ? partial : initial);
      publish(changed);
      expect(await chat(main)).toBe("MAIN-ONLY");
      const compact = () => f.withCompaction({ threshold: 1000, keepRecentTokens: 1 }, () => chat(a));
      const before = reads.length;
      expect(await compact()).toBe(changed);
      expect(reads.length - before).toBe(refresh ? 2 : 1);
      expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).toContain("Archived history summary");
      publish("");
      expect(await chat(a)).toBe(refresh ? "" : changed);
      expect(await compact()).toBe("");
      expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).not.toContain("MAIN-ONLY");
    } finally { await f.close(); }
  }, 12000);
}

test("turn refresh ignores frozen legacy data, errors, timeout and invalid style, then recovers", async () => {
  const { f, chat, publish, model } = await setup(true);
  const a = room("old");
  try {
    const [legacy] = await f.db.insert(sessions).values({ userId: f.userId, ...a, frozenMemorySnapshot: initial }).returning();
    for (const bad of ["offline", "slow", JSON.stringify({ ...JSON.parse(changed), note: "OTHER-ROOM" }), "OTHER-ROOM"]) {
      publish(bad);
      expect(await chat(a)).toBe("");
      expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).not.toContain("OTHER-ROOM");
    }
    publish(changed);
    expect(await chat(a)).toBe(changed);
    const [stored] = await f.db.select().from(sessions).where(eq(sessions.id, legacy.id));
    expect(stored.frozenMemorySnapshot).toBe(initial);
  } finally { await f.close(); }
}, 10000);

test("explicit room overrides mask inherited fields through withdrawal and compaction", async () => {
  const id = crypto.randomUUID();
  const { f, chat, publish, model } = await setup(true, id);
  const a = room("local");
  const local = (detail: string) => JSON.stringify({ tone: "neutral", detail, formatting: "unspecified" });
  try {
    await f.db.insert(sessions).values({ id, userId: f.userId, ...a, frozenMemorySnapshot: initial });
    expect(await chat(a, "Use my room preference")).toBe(local("concise"));
    const prompt = JSON.stringify(model.doStreamCalls.at(-1)!.prompt);
    expect(prompt).toContain("Use my room preference");
    expect(prompt).toContain("Explicit instructions in this room take precedence");
    expect(await chat(room("other"))).toBe(initial);
    publish("");
    expect(await chat(a)).toBe(local("unspecified"));
    publish(changed);
    expect(await f.withCompaction({ threshold: 1000, keepRecentTokens: 1 }, () => chat(a))).toBe(local("detailed"));
    publish("offline");
    expect(await chat(a)).toBe(local("unspecified"));
    expect(await chat(room("other"))).toBe("");
  } finally { await f.close(); }
}, 10000);
