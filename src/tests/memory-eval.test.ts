import { expect, test } from "bun:test";
import { history, projects } from "../../scripts/memory-eval/history";
import { probes } from "../../scripts/memory-eval/probes";
import { classify, evidence, extracted } from "../../scripts/memory-eval/score";
import type { Folder, Unit } from "../../scripts/memory-eval/service";

import { matches } from "../../scripts/eval-holdout";
import { extraHistory, holdoutHistory, questions } from "../../scripts/memory-eval/holdout";

test("history has 500 distinct chronological inputs, project returns, and four distinct options per probe", () => {
  const turns = history();
  expect(new Set(turns.map(t => t.user)).size).toBe(500);
  expect(turns[0].timestamp.slice(0, 10)).toBe("2026-09-12");
  expect(turns.at(-1)!.timestamp.slice(0, 10)).toBe("2026-12-12");
  expect(turns.every((t, i) => !i || t.timestamp > turns[i - 1].timestamp)).toBe(true);
  expect(projects.every((_, i) => turns.filter(t => t.labels.includes(i)).length >= 40)).toBe(true);
  expect(turns.some(t => t.labels.length > 1)).toBe(true);
  expect(probes.length).toBe(32);
  for (const probe of probes) {
    expect(new Set(probe.choices).size).toBe(4);
    expect(probe.checks.every(([n]) => turns[n - 1]?.n === n)).toBe(true);
  }
});

test("evidence must come from one fact per check and extraction requires the original turn", () => {
  const p = probes.find(p => p.question.includes("最新场租"))!;
  const rows = ["青禾读书会旧场租650元", "其他项目380元", "靠近地铁"];
  expect(evidence(p, rows)).toEqual({ complete: 0, ranks: [0, 3], stale: 1 });
  rows.push("青禾读书会预算380元");
  expect(evidence(p, rows)).toEqual({ complete: 4, ranks: [4, 3], stale: 1 });
  const unit = { id: "1", fact_type: "world", document_id: "turn-2", text: rows[3] };
  expect(extracted(p, [unit])[0]).toBe("");
  expect(extracted(p, [{ ...unit, document_id: "turn-302" }])[0]).toBe(rows[3]);
  expect(extracted(p, [{ ...unit, document_id: "turn-302", fact_type: "observation" }])[0]).toBe("");
});

test("theme metrics distinguish mixing from splitting and do not silently assign multi-topic evidence", () => {
  const units: Unit[] = [];
  const source = (id: string, n: number) => {
    units.push({ id: "raw-" + id, text: "", fact_type: "world", document_id: "turn-" + n });
    units.push({ id, text: "", fact_type: "observation", document_id: null, source_memory_ids: ["raw-" + id] });
    return { id, text: "" };
  };
  const tree: Folder = { observation_count: 5, folders: [], files: [
    { kind: "topic", path: "x", title: "X", observations: [source("a", 2), source("b", 4), source("c", 3)] },
    { kind: "topic", path: "y", title: "Y", observations: [source("d", 126), { id: "unknown", text: "" }] },
  ] };
  const result = classify(tree, units);
  expect(result).toMatchObject({ scored: 3, together: 2, pure: 2, mixed: 1, unknown: 1 });
  expect(result.perProject[0]).toMatchObject({ total: 2, buckets: 2, largest: 1 });
});

test("holdout keeps all sources stable while extending history and never scores a partial guess", () => {
  const first = holdoutHistory(), rows = [...first, ...extraHistory()];
  expect(first).toHaveLength(144);
  expect(rows).toHaveLength(500);
  expect(new Set(rows.map(t => t.user)).size).toBe(500);
  expect(rows.every((r, i) => r.n === i + 1 && (!i || rows[i - 1].timestamp < r.timestamp))).toBe(true);
  expect(questions).toHaveLength(30);
  expect(questions.filter(([kind]) => kind === "同名")).toHaveLength(10);
  expect(questions.filter(([, , a]) => a === "未知")).toHaveLength(4);
  expect(matches("295元。", "295")).toBe(true);
  expect(matches("同桌", "高中同桌|同桌")).toBe(true);
  expect(matches("高中同桌或表姐", "高中同桌|同桌")).toBe(false);
  expect(matches("1295元", "295")).toBe(false);
  expect(matches("未知", "表姐")).toBe(false);
});
