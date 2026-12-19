import { expect, test } from "bun:test";
import { recallBudget, recallTables, summarizeRecall } from "../../scripts/agent-eval/recall-metrics";

const good = {
  known: true, executed: true, candidates: true, supported: true, grounded: true,
  abstained: false, correct: true, strict: true, firstMs: 150, totalMs: 240,
  searches: [{ ms: 40, expand: false, chars: 100 }],
  usage: [{ input: 100, cached: 20, output: 10 }, { input: 200, cached: 80, output: 5 }],
};
const prices: Record<string, [number, number, number]> = { gpt: [2, 0.5, 10] };

test("recall compares paired evidence and excludes unknown questions and ungraded transitions", () => {
  const missed = { ...good, supported: false, correct: false, strict: false, abstained: true };
  const s = summarizeRecall("live", [
    good, missed, { ...good, candidates: false }, { ...missed, supported: null },
    { ...good, known: false, abstained: true }, { ...missed, executed: false, supported: null, candidates: null },
  ], true, "gpt", {});
  expect(s).toMatchObject({ total: 6, known: 5, knownAnswered: 2, unknown: 1, answered: 3, failures: 1,
    candidates: 3, sufficient: 2, ungraded: 1, lacking: 1, safe: 1 });
  expect(s.retained).toEqual({ n: 1, total: 2, value: 0.5 });
  expect(s.gained).toEqual({ n: 1, total: 1, value: 1 });
});

test("per-turn first text, end and per-search latency keep separate denominators", () => {
  const s = summarizeRecall("live", [good,
    { ...good, firstMs: 0, searches: [...good.searches, { ms: 100, expand: true }] },
    { ...good, firstMs: null, totalMs: null, executed: false, candidates: null, supported: null,
      correct: false, strict: false, searches: [{ ms: 3000, expand: false, failed: true }] },
  ], true, "gpt", {});
  expect(s.firstMs).toEqual({ n: 2, p50: 0, p95: 150, p99: 150 });
  expect(s.totalMs.n).toBe(2);
  expect(s.latency).toEqual({ n: 4, p50: 40, p95: 3000, p99: 3000 });
  expect(s).toMatchObject({ expanded: 1, searches: 4, searchFailures: 1 });
});

test("recall costs include every step, never bill cached input twice or treat missing records as free", () => {
  const b = recallBudget([good.usage], "gpt", prices);
  expect(b).toMatchObject({ count: 2, complete: 1, expected: 1, input: 300, cached: 100, output: 15, tokens: 315 });
  expect(b.cost).toBeCloseTo((200 * 2 + 100 * 0.5 + 15 * 10) / 1e6, 9);
  expect(b.hitRate).toBeCloseTo(1 / 3);
  for (const missing of [undefined, [], [{ input: 120 }]]) {
    const partial = recallBudget([good.usage, missing], "gpt", prices);
    expect(partial).toMatchObject({ complete: 1, expected: 2, tokens: null, cost: null });
  }
  expect(recallBudget([[{ input: 5, output: 3 }]], "gpt", prices))
    .toMatchObject({ complete: 1, tokens: 8, cached: null, cost: null });
  expect(recallBudget([good.usage], "judge", prices)).toMatchObject({ tokens: 315, cost: null, example: true });
});

test("fixed material reports no online candidates or timings, judge usage is kept separate", () => {
  const fixed = summarizeRecall("fixed", [{ ...good, searches: [], candidates: null }], false, "gpt", {});
  expect(fixed).toMatchObject({ candidates: null, retained: null, gained: null, searches: 0, usageTurns: 1 });
  const judgeCost = recallBudget([good.usage, undefined], "judge", {});
  const md = recallTables({ edition: "v2", dir: "recall", summary: [fixed], judgeCost, missing: 1, calibration: 4 }, "USD").join("\n");
  expect(md).toContain("首字 TTFT");
  expect(md).not.toContain("| 单次检索 |");
  expect(md).toContain("| fixed | gpt | 1/1 (100.0%) | 2 | 300 | 100 | 15 | 315 | 33.3% | — |");
  expect(md).toContain("| 裁判 | judge | 1/2 (50.0%) | 2 | 未上报");
  expect(md).not.toMatch(/null|NaN|undefined/);
});
