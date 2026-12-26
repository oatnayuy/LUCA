import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { untrusted } from "../context/untrusted";
import { dreamRuns, dreamSources, messages, sessions } from "../db/schema";
import { generationKeys } from "../gateway/debouncer";
import { dreamConfig } from "../memory/dreaming/config";
import { runMemoryDream, undoMemoryDream } from "../memory/dreaming/cycle";
import { pageGaps, selectRepairs } from "../memory/dreaming/pageCoverage";
import { compile, isCompound, propose, verifyRetirements } from "../memory/dreaming/plan";
import type { Proposal } from "../memory/dreaming/plan";
import type { Change, Review } from "../memory/dreaming/types";
import { compactEvidence, sameEvidence } from "../memory/hindsight/pageEvidence";
import { maintenance } from "../memory/hindsight/maintenance";
import { decodeEvidence } from "../memory/hindsight/evidence";
import { memoryKey } from "../memory/scope";
import type { MemoryAdapter } from "../memory/store";
import { gatewayFixture } from "./gatewayFixture";
import { startDreamWorker } from "../workers/dreaming";
import { generated, MockLanguageModelV4 } from "./model";

const review: Review = {
  now: new Date("2026-10-01"), topics: [{ id: "a", title: "a", scope: "a" }, { id: "b", title: "b", scope: "b" }],
  facts: ["原定周四", "改到周六", "截止 2026-01-09"].map((text, i) => ({
    topic: "a", id: String(i), document: String(i), text, source: "", time: "2026-01-0" + (i + 1),
  })),
  sources: [{ id: "x", sessionId: "s", text: "明天去游泳", timestamp: "2026-09-29" }],
};
const edit = (fields: Partial<Proposal>): Proposal =>
  ({ op: "move", fact: 1, topic: 2, title: "", scope: "", support: [], text: "", ...fields });

const auditResult = (checks: object[]) => generated({ type: "text", text: JSON.stringify({ checks }) });
const gap = { n: 2, status: "missing", quote: "周六" };
const checks = [{ n: 1, status: "obsolete", quote: "" }, gap, { n: 3, status: "covered", quote: "截止" }];

test("page audits validate evidence in the same page and reject unsupported refreshes", async () => {
  const model = new MockLanguageModelV4({ doGenerate: [
    auditResult([{ ...gap, n: 1 }, gap, { ...gap, n: 3, quote: "周二" }]),
    auditResult([{ ...gap, status: "contradiction" }]),
    auditResult([gap, gap]),
  ] });
  const topics = [{ ...review.topics[0], body: "周四，已经改到周 六" }, review.topics[1]];
  const unverified = new Set<string>();
  expect(await pageGaps(model, 1000, topics, review.facts, unverified)).toEqual(new Set());
  expect(unverified.has("a")).toBe(true);
  expect(await pageGaps(model, 1000, topics, review.facts)).toEqual(new Set(["a"]));
  expect(await pageGaps(model, 1000, topics, review.facts)).toEqual(new Set());
});

test("one independent review can catch an omitted page, never suppresses a move or judges partial evidence", async () => {
  const model = new MockLanguageModelV4({ doGenerate: auditResult(checks) });
  const seen = new Set<string>();
  const repair = (v: Review, ids: string[], mandatory: string[] = []) =>
    selectRepairs(model, 1000, v, review, ids, new Set(mandatory), seen);
  expect(await repair({ ...review, facts: review.facts.slice(0, 1) }, [])).toEqual([]);
  expect(await repair(review, [])).toEqual(["a"]);
  expect(await repair(review, ["a"])).toEqual([]);
  expect(await repair(review, ["a", "b"], ["a", "b"])).toEqual(["a", "b"]);
  expect(model.doGenerateCalls).toHaveLength(1);
});

test("Dreaming accepts only bounded, evidenced changes under the selected policy", () => {
  const policy = dreamConfig.parse({}).daily;
  const stale = edit({ op: "supersede", support: [2] });
  expect(compile(review, policy, [stale]).changes[0]).toMatchObject({ to: "past:a" });
  expect(compile(review, { ...policy, supersede: false }, [stale]).changes).toHaveLength(0);
  expect(compile(review, policy, [edit({ op: "expire", fact: 3, text: "2026-01-09" })]).changes).toHaveLength(1);
  const unsafe = [edit({ topic: 88 }), edit({ op: "add", text: "invented", support: [1] }),
    edit({ op: "supersede", fact: 2, support: [1] }), edit({ op: "duplicate", support: [1] }),
    edit({ op: "expire", fact: 3, text: "2020-01-01" }), edit({ op: "infer", support: [1], text: "guessed" })];
  expect(compile(review, policy, unsafe).rejected).toBe(unsafe.length);
  expect(() => dreamConfig.parse({ daily: { typoo: true } })).toThrow();
  expect(compile(review, { ...policy, split: false }, [edit({ topic: 0, title: "x", scope: "x" })]).changes).toHaveLength(0);
});

test("retired facts stay available only for historical recall, tentative inferences never become facts", () => {
  const data = { results: [{ text: "old", tags: ["past:a"] }, { text: "weak", tags: ["weak:b"] },
    { text: "tentative", tags: ["hypothesis:b"] }, { text: "live", tags: ["b"] },
    { text: "derived", source_fact_ids: ["x"] }], source_facts: { x: { text: "old", tags: ["past:a"] } } };
  expect(decodeEvidence(data).map(r => r.text)).toEqual(["live", "weak"]);
  expect(decodeEvidence(data, true).map(r => r.text)).toEqual(["old", "live", "derived", "weak"]);
});

async function fixture() {
  const model = new MockLanguageModelV4();
  const f = await gatewayFixture(model);
  const { userId, redis, db } = f;
  const prefix = f.env.REDIS_PREFIX;
  const [s, side] = await db.insert(sessions).values([{ userId, scopeType: "main", scopeId: "default" },
    { userId, scopeType: "side", scopeId: "a" }]).returning();
  const [m, ignored] = await db.insert(messages).values(["confirmed", "missed", "blocked"].map(text => ({
    sessionId: s.id, content: untrusted(text) + "\n<active_tasks_ledger>private", role: "user" as const, status: "done" as const,
  }))).returning();
  const partition = memoryKey(prefix, s);
  await db.insert(dreamSources).values([{ partition, messageId: m.id, topics: ["a"] },
    { partition, messageId: ignored.id, topics: [] }]);
  const edits: Change[] = [];
  const adapter: MemoryAdapter = key => ({
    async catalog() { throw new Error("unexpected"); }, async saveFacts() {}, async save() {}, async lookup() { return []; }, async searchNotes() { return []; },
    maintenance: {
      async inspect() { expect(key).toBe(partition); return { topics: review.topics, facts: review.facts }; },
      async body() { return ""; }, async apply(c) { edits.push(c); }, async refresh() {}, async settle() {},
    },
  });
  const config = dreamConfig.parse({ enabled: true, daily: { cooldownHours: 0, idleMinutes: 0 }, deep: { idleMinutes: 0 } });
  return { ...f, edits, side, opts: { db, redis, prefix, sessionId: s.id, adapter, model, config, mode: "daily" as const } };
}
test("Dreaming catches a missed refresh only for reviewed topics with live facts", async () => {
  const f = await fixture();
  try {
    const calls: string[][] = [];
    await runMemoryDream({ ...f.opts, decide: async () => [], adapter: key => {
      const bank = f.opts.adapter(key), store = bank.maintenance!;
      return { ...bank, maintenance: { ...store,
        async inspect() { return { ...await store.inspect(), staleTopics: ["a", "b"] }; },
        async refresh(ids, _, guard) { await guard(); calls.push(ids); },
      } };
    } });
    expect(calls).toEqual([["a"]]);
  } finally { await f.close(); }
});

test("a current page is read back after refresh, retries are bounded and unresolved gaps are reported", async () => {
  const f = await fixture();
  try {
    const calls: string[][] = [];
    const model = new MockLanguageModelV4({ doGenerate: async () => auditResult(checks) });
    const config = { ...f.opts.config, pageMode: "current" as const };
    const result = await runMemoryDream({ ...f.opts, config, model, decide: async () => [],
      adapter: key => {
        const bank = f.opts.adapter(key);
        return { ...bank, maintenance: { ...bank.maintenance!, async refresh(ids, policy, guard) {
          expect(policy.refresh).toBe("full");
          await guard();
          calls.push(ids);
        } } };
      },
    });
    expect(calls).toEqual([["a"], ["a"]]);
    expect(result).toMatchObject({ status: "done", retries: 1, pages: 2, unresolvedPages: 1 });
    expect(model.doGenerateCalls).toHaveLength(3);
  } finally { await f.close(); }
});

test("page verification can be disabled, and a failed audit cannot authorize a write", async () => {
  for (const enabled of [false, true]) {
    const f = await fixture();
    try {
      const model = new MockLanguageModelV4({ doGenerate: auditResult([]) });
      const config = { ...f.opts.config, pageMode: "current" as const, verifyCurrentPages: enabled };
      const result = await runMemoryDream({ ...f.opts, config, model,
        decide: async () => [edit({ op: "refresh", topic: 1, fact: 0 })] });
      expect(result.pages).toBe(enabled ? 0 : 1);
      expect(result.unverifiedPages).toBe(enabled ? 1 : 0);
      expect(model.doGenerateCalls).toHaveLength(enabled ? 1 : 0);
    } finally { await f.close(); }
  }
});

test("daily and deep cursors are independent, exclude unsafe turns and support undo", async () => {
  const f = await fixture();
  try {
    const run = await runMemoryDream({ ...f.opts, decide: async (_, r) => {
      expect(r.sources.map(s => s.text)).toEqual(["confirmed"]);
      return [edit({ op: "supersede", support: [2] })];
    } });
    expect(run.status).toBe("done");
    expect((await runMemoryDream(f.opts)).status).toBe("unchanged");
    expect(f.edits[0]).toMatchObject({ from: "a", to: "past:a" });
    expect(await undoMemoryDream(f.opts, run.runs[0])).toBe("undone");
    expect(f.edits[1]).toMatchObject({ from: "past:a", to: "a" });
    await runMemoryDream({ ...f.opts, decide: async () => [] });
    const deep = await runMemoryDream({ ...f.opts, mode: "deep", decide: async (_, r) => {
      expect(r.sources.map(s => s.text)).toEqual(["confirmed", "missed"]);
      return [];
    } });
    expect(deep.sources).toBe(2);
    expect((await runMemoryDream({ ...f.opts, sessionId: f.side.id })).status).toBe("disabled");
  } finally { await f.close(); }
});

test("an active generation or new input during review prevents edits and advancing the cursor", async () => {
  const f = await fixture();
  try {
    const { lease, pending } = generationKeys(f.opts.prefix, f.opts.sessionId);
    await f.redis.set(lease, "active", "EX", 30);
    expect((await runMemoryDream(f.opts)).status).toBe("busy");
    await f.redis.del(lease);
    const result = await runMemoryDream({ ...f.opts, decide: async () => {
      await f.redis.set(pending, "new", "EX", 30);
      return [edit({ op: "supersede", support: [2] })];
    } });
    expect(result.status).toBe("busy");
    expect(f.edits).toEqual([]);
    const [row] = await f.db.select().from(dreamSources).where(eq(dreamSources.partition, memoryKey(f.opts.prefix,
      { userId: f.userId, id: f.opts.sessionId, scopeType: "main" })));
    expect(row.reviewed).toBe(false);
  } finally { await f.close(); }
});

test("scheduled reviews travel through BullMQ once and don't write to the chat", async () => {
  const f = await fixture();
  const model = new MockLanguageModelV4({ doGenerate: async () => generated({ type: "text", text: '{"ownership":[],"edits":[]}' }) });
  const runner = startDreamWorker({ ...f.opts, model })!;
  try {
    await runner.ready;
    await runner.schedule("daily");
    const runs = () => f.db.select().from(dreamRuns).where(eq(dreamRuns.sessionId, f.opts.sessionId));
    for (let i = 0; i < 80 && (await runs())[0]?.status !== "done"; i++) await Bun.sleep(50);
    expect((await runs()).map(r => r.status)).toEqual(["done"]);
    await runner.schedule("daily");
    expect((await f.rows(f.opts.sessionId)).length).toBe(3);
    expect(model.doGenerateCalls).toHaveLength(1);
  } finally {
    await runner.close();
    await f.close();
  }
}, 10_000);

test("canonical assignments can merge and split a page but never override an explicit exception", async () => {
  let step = 0;
  const model = new MockLanguageModelV4({ doGenerate: async () => generated({ type: "text", text: JSON.stringify(step++ ? {
    checks: [{ pair: 1, result: "complete-replacement", stillNeeded: "" }],
  } : {
    ownership: [{ topic: 1, matter: "item", canonicalTopic: 2 }, { topic: 2, matter: "item", canonicalTopic: 2 }],
    edits: [edit({ op: "supersede", support: [2] }), edit({ fact: 3, topic: 0, title: "Independent", scope: "Other" })],
  }) }) });
  const policy = dreamConfig.parse({}).deep;
  const plan = compile(review, policy, await propose(model, review, policy, 3000));
  expect(plan.changes).toContainEqual({ kind: "move", document: "0", from: "a", to: "past:a" });
  expect(plan.changes).toContainEqual({ kind: "move", document: "1", from: "a", to: "b" });
  expect(plan.changes.find(c => c.kind === "move" && c.document === "2")).toMatchObject({ to: expect.stringMatching(/^topic:/) });
  expect(plan.rejected).toBe(0);
});

test("bounded review resumes on unexamined facts without resending raw turns", async () => {
  const f = await fixture();
  try {
    const config = dreamConfig.parse({ enabled: true, daily: { factBatch: 1, maxBatches: 1, idleMinutes: 0, sources: "off" } });
    const seen: string[] = [];
    for (const status of ["partial", "partial", "done"]) {
      const run = await runMemoryDream({ ...f.opts, config, decide: async (_, r) => {
        expect(r.sources).toEqual([]);
        seen.push(...r.facts.map(f => f.id));
        return [];
      } });
      expect(run.status).toBe(status);
    }
    expect(seen).toEqual(["0", "1", "2"]);
  } finally { await f.close(); }
});

test("failed writes keep the input eligible and new online revisions block stale rollback", async () => {
  const f = await fixture();
  try {
    const decide = async () => [edit({ op: "supersede", support: [2] })];
    const partition = memoryKey(f.opts.prefix, { id: f.opts.sessionId, userId: f.userId, scopeType: "main" });
    const store = f.opts.adapter(partition);
    store.maintenance!.apply = async () => { throw new Error("offline"); };
    await expect(runMemoryDream({ ...f.opts, adapter: () => store, decide })).rejects.toThrow("offline");
    const run = await runMemoryDream({ ...f.opts, decide });
    expect(run.edits).toBe(1);
    await f.redis.incr(f.opts.prefix + ":topics:" + partition + ":revision");
    expect(await undoMemoryDream(f.opts, run.runs[0])).toBe("stale");
    expect(f.edits).toHaveLength(1);
  } finally { await f.close(); }
});

test("review batches never treat an unseen owner or a retired source as a missing fact", async () => {
  const f = await fixture();
  try {
    const { db, opts } = f;
    const partition = memoryKey(opts.prefix, { userId: f.userId, id: opts.sessionId, scopeType: "main" });
    const [next] = await db.insert(messages).values({ sessionId: opts.sessionId, status: "done", role: "user", content: untrusted("next") }).returning();
    await db.insert(dreamSources).values({ messageId: next.id, topics: ["b"], partition });
    const config = dreamConfig.parse({ enabled: true, daily: { topicBatch: 1, idleMinutes: 0, maxBatches: 3 } });
    const seen: string[] = [];
    const result = await runMemoryDream({ ...opts, config, decide: async (_, batch) => {
      seen.push(batch.topics.map(t => t.id).join() + "/" + batch.sources.map(s => s.text).join());
      return [];
    } });
    expect(result.status).toBe("done");
    expect(seen).toEqual(["a/confirmed", "b/next"]);
    const unsafe = { ...review, incompleteSources: new Set(["x"]) };
    expect(compile(unsafe, config.daily, [edit({ op: "add", support: [1], text: "明天去游泳" })]).changes).toHaveLength(0);
  } finally { await f.close(); }
});

test("only complete current evidence from one authorized topic can replace generated prose", async () => {
  const id = "topic:" + crypto.randomUUID();
  const row = { text: "No access on day 9", state: "valid", fact_type: "world", tags: [id] };
  const get = (f: object, total = 1) => compactEvidence(id, 100, async path => {
    expect(new URL(path, "http://local").searchParams.get("tags")).toBe(id);
    return { total, items: [f] };
  });
  expect(await get(row)).toEqual([row.text]);
  expect(await get(row, 2)).toBeUndefined();
  expect(await get({ ...row, tags: ["elsewhere"] })).toBeUndefined();
  expect(await get({ ...row, tags: [id, "elsewhere"] })).toBeUndefined();
  expect(await get({ ...row, state: "invalidated" })).toBeUndefined();
  expect(await get({ ...row, text: "a".repeat(101) })).toBeUndefined();
  expect(sameEvidence("- Access on day 9", [row.text])).toBe(false);
  expect(sameEvidence("- No access on day 8", [row.text])).toBe(false);
  expect(sameEvidence("- No access on day 9\n- not stated", [row.text])).toBe(false);
});

test("native page refresh is reused only after evidence verification, force rebuild still works", async () => {
  const id = "topic:" + crypto.randomUUID();
  let writes = 0;
  let body = "- Exact value";
  const native = maintenance(async (method, path) => {
    if (path === "/stats") return { pending_operations: 0 };
    if (path === "/pages/tree") return { roots: [{ id: "p", tags: [id], mental_model_id: "mm" }] };
    if (path.startsWith("/memories/list?")) return { total: 1, items: [
      { tags: [id], state: "valid", fact_type: "world", text: "Exact value" },
    ] };
    if (path === "/pages/p") return { body };
    if (method === "POST" && path === "/mental-models/mm/refresh") {
      writes++;
      return { operation_id: "done" };
    }
    if (path === "/operations/done") return { status: "completed" };
    throw new Error(path);
  }, async () => [], async () => {}, 2000, 400);
  const policy = dreamConfig.parse({}).daily;
  expect(await native.refresh([id], policy, async () => {})).toBe(1);
  expect(writes).toBe(0);
  await native.refresh([id], { ...policy, refreshAll: true }, async () => {});
  body += "\n- Unsupported assertion";
  await native.refresh([id], policy, async () => {});
  expect(writes).toBe(2);
});

test("one verification call preserves independent details and rejects missing or ambiguous evidence", async () => {
  const input: Review = { ...review, facts: ["A, B", "A revised", "C", "D", "E"].map((text, i) => ({
    text, id: String(i), topic: "a", document: String(i), source: "", time: "2026-03-0" + (i + 1),
  })) };
  const model = new MockLanguageModelV4({ doGenerate: async () => generated({ type: "text", text: JSON.stringify({
    checks: [
      { pair: 1, result: "partial", stillNeeded: "B" },
      { pair: 2, result: "entirely-repeated", stillNeeded: "" },
      { pair: 3, result: "complete-replacement", stillNeeded: "" },
      { pair: 3, result: "uncertain", stillNeeded: "" },
    ],
  }) }) });
  const changes = [edit({ op: "supersede", support: [2] }), edit({ op: "duplicate", fact: 3, support: [4] }),
    edit({ op: "supersede", fact: 4, support: [5] }), edit({ op: "duplicate", fact: 5, support: [2] })];
  const policy = dreamConfig.parse({ daily: { preserveCompoundFacts: false } }).daily;
  expect(await verifyRetirements(model, input, policy, changes, 1000)).toEqual([changes[1]]);
  expect(await verifyRetirements(model, input, policy, [], 1000)).toEqual([]);
  expect(await verifyRetirements(model, input, { ...policy, verifyRetirements: false }, changes, 1000)).toEqual(changes);
  expect(model.doGenerateCalls).toHaveLength(1);
});

test("whole-document retirement protects compound evidence in either language without paying for another decision", async () => {
  const model = new MockLanguageModelV4();
  const policy = dreamConfig.parse({}).daily;
  for (const text of ["场馆在北区，联系人是周洋。", "In the north wing. The owner is Lee.", "A, B"]) {
    const input = { ...review, facts: review.facts.map((f, n) => n === 1 ? f : { ...f, text }) };
    const exactCopy = edit({ op: "duplicate", support: [3] });
    const changes = [edit({ op: "supersede", support: [2] }), edit({ op: "duplicate", support: [2] }),
      edit({ op: "expire" }), edit({ op: "weaken" }), exactCopy];
    expect(await verifyRetirements(model, input, policy, changes, 1000)).toEqual([exactCopy]);
  }
  expect(model.doGenerateCalls).toHaveLength(0);
  expect(isCompound("Price 3.50.")).toBe(false);
});

test("the long dialogue and frozen translations use valid and consistent evidence references", async () => {
  const { longChat } = await import("../../scripts/agent-eval/dream-long");
  const { facts, translations } = await import("../../scripts/agent-eval/dream-language-cases");
  const { sourceTurns } = await import("../../scripts/agent-eval/dream-replay");
  expect(longChat.turns).toHaveLength(50);
  expect(facts.length).toBe(sourceTurns.length);
  expect(translations.length).toBe(longChat.checks.length);
  expect(longChat.anchors?.length).toBe(longChat.expected.length);
  const single = new Set<number>();
  for (const [i, anchors] of longChat.anchors!.entries()) {
    for (const turn of anchors) {
      expect(sourceTurns).toContain(turn);
      expect(single.has(turn)).toBe(false);
      expect(longChat.expected[i]).toContain(turn);
      single.add(turn);
    }
  }
  for (const [, set] of translations) {
    expect(set.every(group => group.length && group.every(id => id >= 0 && id < facts.length))).toBe(true);
  }
});
