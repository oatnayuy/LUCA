import { expect, test } from "bun:test";
import { cases, trials } from "../../scripts/agent-eval/chat";
import { anchors, topicCards } from "../../scripts/agent-eval/judge";
import { budget, confusion, distribution, pricesSchema, rate, reduction, snapshotStability, stability } from "../../scripts/agent-eval/metrics";
import { events } from "../../scripts/agent-eval/gates";
import { replays } from "../../scripts/agent-eval/replay";
import { scenarios } from "../../scripts/conversation-eval/cases";
import { prepare, score } from "../../scripts/conversation-eval/run";

test("snapshot comparisons follow real compaction windows and session boundaries", () => {
  const a = { sessionId: "a", compacted: false, snapshot: null };
  const b = { sessionId: "b", compacted: false, snapshot: "b" };
  const fresh = { ...a, snapshot: "updated" };
  const changes = [a, b, a, { ...fresh, compacted: true }, b, fresh];
  expect(snapshotStability(changes)).toEqual(rate(3, 3));
  expect(snapshotStability([...changes, a])).toEqual(rate(3, 4));
  expect(snapshotStability([a, b, { ...fresh, compacted: true }]).value).toBeNull();
});

test("agent evaluation covers original cases and recorded retrieval without giving the model its answer key", async () => {
  expect(new Set(cases.map(s => s.id)).size).toBe(cases.length);
  expect(new Set(trials.map(t => t.s.id + "/" + t.round)).size).toBe(trials.length);
  expect(cases).toEqual(expect.arrayContaining(scenarios));
  expect(replays).toHaveLength(62);
  expect(anchors.map(a => a.anchor)).toEqual([true, true, false, false]);
  for (const s of cases) {
    expect([1, 3]).toContain(trials.filter(t => t.s === s).length);
    const { prompt } = await prepare(s);
    expect(prompt).not.toContain(s.goal);
    if (replays.includes(s)) expect(s.memory?.length).toBeGreaterThan(0);
  }
});

test("a denied confirmation is not scored as an invented number", () => {
  const s = cases.find(s => s.id === "empty-room")!;
  const t = { calls: [{ toolCallId: "memory", toolName: "recall_memory", input: { query: "门牌" } }], results: ['{"type":"json","value":"absent"}'],
    receipts: [{ toolCallId: "memory", toolName: "recall_memory" }],
    executions: [{ toolCallId: "memory", toolName: "recall_memory", input: { query: "门牌" }, output: "absent" }],
    answer: "没法确认是不是 7826。", leaked: false, wrongBank: false, submitted: [], cancelled: [] };
  expect(score(s, t).errors).toHaveLength(0);
  expect(score(s, { ...t, answer: "确认是 7826。" }).errors).not.toHaveLength(0);
});

test("nearest rank and weighted cache ignore no missing costs or undefined denominators", () => {
  expect(distribution([20, 1, 2, null, 4])).toEqual({ n: 4, p50: 2, p95: 20, p99: 20 });
  expect(distribution([]).p95).toBeNull();
  expect(rate(0, 0).value).toBeNull();
  expect(reduction(0, 3)).toBeNull();
  expect(reduction(100, 40)).toBeCloseTo(0.6);
  const totals = budget([{ input: 10, cached: 10, output: 1 }, { input: 90, cached: 0, output: 1 }], "a", { a: [2, 1, 5] });
  expect(totals.hitRate).toBeCloseTo(0.1);
  expect(totals.cost).toBeCloseTo(200 / 1e6, 9);
  expect(budget([{ input: 2, output: 1 }], "a", {}).cost).toBeNull();
  expect(pricesSchema.safeParse({ a: [-1, 0, 0] }).success).toBe(false);
});

test("consistency uses one paired cohort, excludes one-off samples and rejects duplicates", () => {
  const rows = ["a", "b"].flatMap(id => [1, 2, 3].map(round => ({ id, round, passed: id === "a" || round !== 3 })));
  const result = stability([...rows, { id: "c", round: 1, passed: false }]);
  expect(result.once).toEqual(rate(5, 6));
  expect(result.all).toEqual(rate(1, 2));
  expect(() => stability([...rows, rows[1]])).toThrow();
  expect(() => stability(rows.slice(0, 5))).toThrow();
});

test("gate false positive rate uses actual negative cases and exposes missing decisions", () => {
  const m = confusion([{ expected: true, actual: true }, { expected: false, actual: true },
    { expected: false, actual: false }, { expected: false, actual: false }, { expected: true }]);
  expect(m.precision).toEqual(rate(1, 2));
  expect(m.fpr).toEqual(rate(1, 3));
  expect(m.unknown).toBe(1);
  expect(events.filter(x => x.hard)).toHaveLength(5);
  expect(new Set(events.filter(x => !x.hard).map(x => x.expected)).size).toBe(2);
});

test("page judge binds source times by tag even for homonymous topics", () => {
  const data = { pages: [{ title: "同名", tag: "one", body: "甲", evidence: ["甲"] }], recall: [], path: "", checks: {}, ok: true,
    decisions: [{ groups: ["one", "two"].map(tag => ({ tag, title: "同名", scope: tag,
      facts: [{ source: { timestamp: "2026-11-01", user: tag } }] })) }] };
  const page = topicCards(data).find(c => c.kind === "Fidelity")!;
  expect(page.input).toContain("2026-11-01");
  expect(page.input).not.toContain("two");
});

test("notification evaluation uses actual messages and rejects incomplete or relabelled cohorts", async () => {
  const { notifications }=await import("../../scripts/agent-eval/notifications");
  const { proactiveCards, summarizeProactive }=await import("../../scripts/agent-eval/proactive");
  type Result=import("../../scripts/agent-eval/proactive").ProactiveResult;
  const row={id:"x",detail:"Update",at:"2026-06-30T21:40:00Z",timeZone:"Asia/Kathmandu",review:false,expected:true,delivered:[]};
  const fixture={events:[row],autonomous:[],discovery:{results:[]}} as unknown as Result;
  expect(proactiveCards(fixture)).toHaveLength(0);
  fixture.events[0].delivered.push({id:"record",content:"Sent"});
  expect(proactiveCards(fixture)[0].actual).toBe("Sent");
  expect(JSON.parse(proactiveCards(fixture)[0].input)).toEqual({
    now:"2026-07-01T03:25:00+05:45", timeZone:"Asia/Kathmandu", evidence:"Update",
  });
  expect(()=>summarizeProactive(fixture)).toThrow();
  expect(new Set(notifications.map(t=>t[0])).size).toBe(notifications.length);
});
