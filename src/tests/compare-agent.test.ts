import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { suiteFor, type Edition } from "../../scripts/agent-eval/chat";
import { fraction, stability } from "../../scripts/agent-eval/metrics";
import { version } from "../../scripts/agent-eval/regression";
import { changes, compareAgent, verifyRun } from "../../scripts/compare-agent";

function fixture(edition: Edition, code = "test") {
  const checks = suiteFor(edition).trials.map(({ s, round }) => ({
    id: s.id, group: s.group, input: s.input, goal: s.goal, round,
    passed: round !== 2, score: round === 2 ? undefined : 0.9,
  }));
  const metrics = {
    config: { edition, version: code, primary: "answer", judge: "judge" },
    initial: fraction(checks.filter(t => t.round === 1), t => t.passed),
    all: fraction(checks, t => t.passed), stable: stability(checks),
  };
  return { metrics, reviews: { edition, checks: checks.reverse() } };
}

test("offline comparison aligns the main bank, separates hidden evidence and notices schema literal changes", async () => {
  const report = await compareAgent([]);
  const ids = report.split("\n").filter(line => line.startsWith("| ")).slice(2).map(line => line.split(" | ")[0].slice(2));
  expect(ids).toEqual(suiteFor("v1").cases.map(s => s.id));
  expect(ids).toHaveLength(145);
  expect(report).toContain("未比较 Zod 自定义校验");
  expect(report).toContain("至少一次 未请求核实展板历史颜色");
  expect(report).not.toContain("## 运行结果");
  const s = suiteFor("v2").cases.find(s => s.id === "skill-1")!;
  const inputs = s.inputs!.map(check => ({ ...check, schema: z.object({ text: z.literal("another input") }) }));
  expect(changes(s, { ...s, inputs }).filter(Boolean)).toHaveLength(1);
  expect(changes(s, { ...s, memory: "仅查询后可见" })[1]).toBe("");
  expect(changes(s, { ...s, memory: "仅查询后可见" })[2]).toContain("仅查询后可见");
});

test("mixed editions, stale prompts, invalid trials and inconsistent metrics are rejected", () => {
  const { metrics, reviews } = fixture("v2");
  const { checks } = reviews;
  const first = checks[0];
  const verify = (replacement: typeof checks) => verifyRun("v2", "test", metrics, { ...reviews, checks: replacement });
  expect(verify(checks).results.size).toBe(145);
  expect(() => verify(checks.slice(1))).toThrow();
  expect(() => verify([...checks, first])).toThrow();
  for (const change of [{ id: "unknown" }, { round: 4 }, { input: "stale" }, { goal: "stale" }]) {
    expect(() => verify([{ ...first, ...change }, ...checks.slice(1)])).toThrow();
  }
  expect(() => verifyRun("v1", "test", metrics, reviews)).toThrow();
  expect(() => verifyRun("v2", "test", metrics, { ...reviews, edition: "v1" })).toThrow();
  expect(() => verifyRun("v2", "other-code", metrics, reviews)).toThrow();
  expect(() => verifyRun("v2", "test", { ...metrics, initial: metrics.all }, reviews)).toThrow();
});

test("two local run directories report ordered rounds and distinct trial and stability denominators", async () => {
  const dir = await mkdtemp(join(tmpdir(), "luca-compare-"));
  try {
    const code = version();
    const dirs = [join(dir, "v1"), join(dir, "v2")];
    for (const edition of ["v1", "v2"] as const) {
      for (const [file, data] of Object.entries(fixture(edition, code))) {
        await Bun.write(join(dir, edition, file + ".json"), JSON.stringify(data));
      }
    }
    const report = await compareAgent(dirs);
    expect(report).toContain("145/145 (100.0%) | 24/48 (50.0%) | 0/24 (0.0%)");
    expect(report).toContain("✓ 0.9 / ✗ 缺分 / ✓ 0.9");
    expect(report).toContain("不能直接归因于模型");
    await expect(compareAgent(dirs.toReversed())).rejects.toThrow();
    await expect(compareAgent(dirs.slice(1))).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
