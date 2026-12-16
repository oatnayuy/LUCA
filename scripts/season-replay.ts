// Replay the last deep review from a frozen, unmodified synthetic season.
// Only the planner calls a model. No bank, queue or database writes.
import { wrapLanguageModel } from "ai";
import { readWorkerEnv } from "../src/config/env";
import { createModels } from "../src/llm/provider";
import { untrusted } from "../src/context/untrusted";
import { selectBatch } from "../src/memory/dreaming/batch";
import { dreamConfig } from "../src/memory/dreaming/config";
import { compile, propose } from "../src/memory/dreaming/plan";
import { packSources } from "../src/memory/dreaming/sources";
import type { Change, Fact, Review } from "../src/memory/dreaming/types";
import { dialogue } from "./agent-eval/dream-season";
import { tokenCost, topology } from "./agent-eval/season-measures";
import { usage } from "./agent-eval/runtime";

const dir = process.argv[2];
if (!/^reports\/dreaming-abc-[a-f0-9-]{36}\/B$/.test(dir) || !process.argv.includes("--live")) {
  throw Error("Expected an isolated fixed-period season directory and --live");
}
const read = (name: string) => Bun.file(dir + "/" + name + ".json").json();
const trial = await read("trial");
const events = (await read("progress")).events;
const last = events.at(-1);
if (JSON.stringify(await read("dialogue")) !== JSON.stringify(dialogue) || trial.arm !== "B" ||
  last?.mode !== "deep" || last.n * 50 !== dialogue.length || last.runs.some((r: { edits: number }) => r.edits)) {
  throw Error("Replay requires the original dialogue and a final deep pass with no structural edits");
}
const ids: string[] = await read("sources");
const snapshot: Pick<Review, "facts" | "topics" | "excluded"> = await read("window-" + last.n);
const notes: { id: string; body: string }[] = await read("notes");
const first = events.slice(0, -1).findLast((e: { mode: string }) => e.mode === "deep")?.n * 50 || 0;
const config = dreamConfig.parse(trial.protocol.settings);
const policy = config.deep;
const calls: Parameters<typeof tokenCost>[0] = [];
const diagnostics: unknown[] = [];
const model = createModels(readWorkerEnv())[config.model];
const tracked = wrapLanguageModel({ model, middleware: { async wrapGenerate({ doGenerate }) {
  const response = await doGenerate();
  const answer = response.content.find(part => part.type === "text");
  if (answer?.type === "text" && answer.text.trim().startsWith("{")) {
    const parsed = JSON.parse(answer.text);
    if (parsed.ownership) diagnostics.push({ ownership: parsed.ownership, comparisons: parsed.comparisons });
  }
  calls.push({ phase: "replay", kind: "plan", model: model.modelId, ...usage(response.usage) });
  return response;
} } });
const now = new Date(Date.UTC(2026, 11, 13));
if (process.argv.includes("--controls")) {
  // Same names with distinct referents. No answer key enters the review.
  const pairs = [
    ["灯塔工作坊春季场", "灯塔工作坊秋季场"],
    ["旧街访谈文字版", "旧街访谈音频版"],
    ["River Festival 2023", "River Festival 2025"],
    ["松树剧团周二排练", "松树剧团周五排练"],
    ["山城周末徒步", "山城周末骑车"],
    ["湖心花园东区改造", "湖心花园西区改造"],
  ];
  const topics = pairs.flat().map((title, i) => ({ id: String(i), title, scope: title }));
  const facts = topics.map(({ title, id }) => ({ topic: id, source: id, id, document: id,
    text: title + "的联络编号为 K" + id, time: now.toISOString() }));
  const review: Review = { now, topics, facts, sources: [] };
  const plan = compile(review, policy, await propose(tracked, review, policy, config.timeoutMs));
  console.log(JSON.stringify({ pairs, plan, diagnostics, cost: tokenCost(calls) }, null, 2));
  process.exit(0);
}
let rows = ids.slice(first).map((id, j) => {
  const turn = dialogue[first + j];
  return { id, topics: [...new Set(snapshot.facts.filter(f => f.source === id).map(f => f.topic))],
    created: new Date(Date.UTC(2026, 8, 14 + turn.day - 1, 1) + (j % 50) * 90_000), content: untrusted(turn.text) };
});
let remaining = snapshot.topics.map(t => t.id), seen: string[] = [];
const output: Fact[] = snapshot.facts.map(f => ({ ...f }));
const batches: { topics: string[]; sources: number; documents: string[]; changes: Change[]; rejected: number }[] = [];
while (rows.length || remaining.length) {
  const pending = packSources(rows.slice(0, policy.sourceBatch + 1), policy, trial.scope.id);
  const todo = [...new Set([...pending.topics, ...remaining])];
  const batch = selectBatch(snapshot, policy, todo, seen, pending, true);
  const review: Review = { now, facts: batch.facts, sources: batch.sources,
    incompleteSources: batch.incompleteSources, excluded: snapshot.excluded,
    topics: batch.topics.map(t => ({ ...t, body: notes.find(n => n.id === t.id)?.body })) };
  const plan = compile(review, policy, await propose(tracked, review, policy, config.timeoutMs));
  for (const change of plan.changes) {
    if (change.kind === "move") {
      const fact = output.find(f => f.document === change.document);
      if (!fact || fact.topic !== change.from) throw Error("Overlapping edits in frozen replay");
      fact.topic = change.to;
    } else if (change.kind === "add") {
      output.push({ id: change.document, topic: change.topic, text: change.text, document: change.document,
        source: change.source.id, time: change.source.timestamp });
    }
  }
  batches.push({ topics: review.topics.map(t => t.id), sources: batch.sources.length,
    documents: review.facts.map(f => f.document), changes: plan.changes, rejected: plan.rejected });
  console.error("复核第", batches.length, "批，", review.topics.length, "页，拟修改", plan.changes.length, "处");
  if (batches.length > 100) throw Error("Review did not finish");
  rows = rows.filter(r => !batch.reviewed.includes(r.id));
  remaining = batch.remaining;
  seen = batch.seen;
}
const before = topology(snapshot.facts, ids, ids.length);
const after = topology(output, ids, ids.length);
const together = before.split.filter(i => {
  const docs = snapshot.facts.filter(f => dialogue[ids.indexOf(f.source)].subject === i);
  return batches.some(b => docs.every(f => b.documents.includes(f.document)));
});
console.log(JSON.stringify({ before, after, together, cost: tokenCost(calls), batches, diagnostics }, null, 2));
