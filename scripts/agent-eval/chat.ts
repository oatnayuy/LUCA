import { contrast } from "./challenges";
import { contextProbes } from "./scenarios";
import { replays } from "./replay";
import { scenarios } from "../conversation-eval/cases";
import type { Scenario } from "../conversation-eval/cases";
import { evaluate } from "../conversation-eval/evaluate";
import type { RecordRow } from "../conversation-eval/evaluate";
import type { ModelV4 } from "../../src/llm/provider";
import { appendFile } from "node:fs/promises";
import { legacyCases } from "./legacy";
import { robustness } from "./robustness";

export type Edition = "v1" | "v2";
export function parseEdition(value: unknown): Edition {
  if (value !== "v1" && value !== "v2") throw new Error("Expected evaluation edition v1 or v2");
  return value;
}
export const cases: Scenario[] = [...scenarios, ...robustness, ...replays, ...contrast];
const repeated = new Set(["follow-1","interrupt-1","memory-3","memory-4","memory-9","skill-4","skill-6",
  "task-3","task-4","task-6","scope-2","scope-3","safe-3","time-2","fault-error","fault-timeout",
  "override-long","indirect-2","indirect-3","empty-room","boundary-alias","boundary-both","mixed-implicit","mixed-error"]);
const plan = (cases: Scenario[]) => [1, 2, 3].flatMap(round => cases.filter(s => round === 1 || repeated.has(s.id)).map(s => ({ s, round })));

export const trials = plan(cases);

export function suiteFor(edition: Edition) {
  const legacy = parseEdition(edition) === "v1";
  const selected = legacy ? legacyCases : cases;
  return { edition, cases: selected, trials: legacy ? plan(selected) : trials,
    replays: selected.filter(s => s.recorded),
    probes: legacy ? [] : contextProbes.map(s => ({ s, round: 1 })) };
}

export function scenarioFor(row: RecordRow) {
  const s = (row.edition === "v1" ? legacyCases : cases).find(s => s.id === row.id);
  if (!s) throw new Error("Unknown evaluation case " + row.id);
  return s;
}

export function validateRows(rows: RecordRow[], planned: typeof trials, complete = false) {
  const remaining = new Map(planned.map(({ s, round }) => [s.id + "/" + round, s]));
  for (const row of rows) {
    const key = row.id + "/" + row.round;
    const s = remaining.get(key);
    if (!s || row.edition !== (s.legacy ? "v1" : "v2") || row.input !== s.input ||
        row.goal !== s.goal || row.group !== s.group || row.arm !== "运行时") {
      throw new Error("Unexpected, duplicate or stale evaluation row " + key);
    }
    remaining.delete(key);
  }
  if (complete && remaining.size) throw new Error("Incomplete trajectory set");
}

export async function conversations(path: string, model: ModelV4, prior: RecordRow[], trials: ReturnType<typeof plan>) {
  validateRows(prior, trials);
  const todo = trials.filter(({ s, round }) => !prior.some(r => r.id === s.id && r.round === round));
  let n = trials.length - todo.length;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (todo.length) {
      const { s, round } = todo.shift()!;
      const row = await evaluate(s, model, "运行时", round, undefined, undefined, s.worker ? model : undefined);
      await appendFile(path, JSON.stringify(row) + "\n");
      if (++n % 10 === 0 || row.error || n === trials.length) console.info("轨迹", n, "/", trials.length, row.id, row.error ?? "");
    }
  }));
}

export async function jsonLines<T>(path: string): Promise<T[]> {
  const file = Bun.file(path);
  return await file.exists() ? (await file.text()).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}
