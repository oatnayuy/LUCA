import assert from "node:assert/strict";
import { appendFile, mkdir } from "node:fs/promises";
import { recallOptions, decodeEvidence } from "../src/memory/hindsight/evidence";
import { renderEvidence } from "../src/memory/recall";
import { jsonLines } from "./agent-eval/chat";
import { replays } from "./agent-eval/replay";
import { probes } from "./memory-eval/probes";
import { readWorkerEnv } from "../src/config/env";
import { createModels } from "../src/llm/provider";
import { evaluate, type RecordRow } from "./conversation-eval/evaluate";
import { anchors, chatCards, chatKey, diagnosticCards, judge, type Verdict } from "./agent-eval/judge";
import { config } from "./agent-eval/regression";
import { budget, distribution } from "./agent-eval/metrics";

// Replay fixed queries in an isolated HS instance. Answer and grade make paid model calls.
const [stage, source, dir] = Bun.argv.slice(2);
assert(/^reports\/recall-[a-z0-9-]+$/.test(source) && /^reports\/rerank-[a-z0-9-]+$/.test(dir));
type Query = { query: string; history: boolean; expand: boolean };
type Sample = { arm: string; id: string; searches: Query[] };
type Capture = Query & { ms: number; hybrid?: string; provider: string; candidates: string[]; reranker?: string };
type Replay = { id: string; searches: Capture[] };

async function record(provider: "tei" | "rrf" | "siliconflow") {
  const file = dir + "/" + provider + ".jsonl";
  const recorded = (await jsonLines<Sample>(source + "/chat.jsonl")).filter(r => r.arm === "4096");
  const jobs = replays.map((s, i) => {
    const rows = recorded.filter(r => r.id === s.id);
    assert.equal(rows.length, 1);
    assert(rows[0].searches.length);
    return { id: s.id, bank: Number(i >= probes.length), searches: rows[0].searches };
  });
  const done = await Bun.file(file).exists() ? await jsonLines<Replay>(file) : [];
  for (const [i, job] of jobs.entries()) {
    if (done.some(r => r.id === job.id)) continue;
    const searches: Capture[] = [];
    for (const { query, history, expand } of job.searches) {
      const start = performance.now();
      const response = await fetch("http://127.0.0.1:18941/v1/default/banks/lucarank-test-" + job.bank + "/memories/recall", {
        method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, ...recallOptions, prefer_observations: !expand, trace: provider === "siliconflow" }),
        signal: AbortSignal.timeout(60_000),
      });
      assert(response.ok, "HS " + response.status);
      const data = await response.json();
      const reranker = data.trace?.reranker_provider;
      if (provider === "siliconflow") assert.equal(reranker, provider);
      const rows = decodeEvidence(data, history);
      assert(rows.length && rows.every(r => !r.topicIds.length), "Expected untagged synthetic fact corpus");
      const providerText = renderEvidence(query, rows);
      const ms = Math.round(performance.now() - start);
      const hybrid = provider === "siliconflow" ? undefined : renderEvidence(query, rows, "hybrid");
      assert((hybrid?.length ?? 0) <= 2000 && providerText.length <= 2000);
      searches.push({ query, history, expand, ms, hybrid, provider: providerText, reranker, candidates: rows.map(r => r.line) });
    }
    await appendFile(file, JSON.stringify({ id: job.id, searches }) + "\n");
    if (i % 10 === 0) console.log(provider, i + 1, searches[0].ms, "ms");
  }
}

const silicon = Bun.argv.includes("--siliconflow");
const arms = silicon ? ["C"] : ["A", "B", "C"];
const captures = async (name: string) => {
  const data = await jsonLines<Replay>(dir + "/" + name + ".jsonl");
  assert.equal(data.length, replays.length);
  return replays.map(s => {
    const found = data.filter(t => t.id === s.id);
    assert.equal(found.length, 1);
    return found[0].searches;
  });
};

async function materialByArm() {
  const ranked = await captures(silicon ? "siliconflow" : "tei");
  const keys = (rows: Query[]) => rows.map(({ query, history, expand }) => [query, history, expand]);
  if (silicon) {
    const original = (await jsonLines<Sample>(source + "/chat.jsonl")).filter(r => r.arm === "4096");
    ranked.forEach((rows, i) => {
      assert(rows.every(hit => hit.reranker === "siliconflow"));
      const sample = original.find(r => r.id === replays[i].id);
      assert(sample);
      assert.deepEqual(keys(rows), keys(sample.searches));
    });
    return () => ranked;
  }
  const baseline = await captures("rrf");
  baseline.forEach((rows, i) => assert.deepEqual(keys(rows), keys(ranked[i])));
  return (arm: string) => arm === "A" ? baseline : ranked;
}

async function answer() {
  const env = readWorkerEnv(), cfg = config(false);
  assert.notEqual(cfg.primary, cfg.judge);
  const model = createModels(env).primary;
  const materialFor = await materialByArm();
  const file = dir + "/chat.jsonl";
  const done = await Bun.file(file).exists() ? await jsonLines<RecordRow>(file) : [];
  if (!done.length) await Bun.write(dir + "/config.json", JSON.stringify({ ...cfg, source, recallOptions }, null, 2));
  const jobs = replays.flatMap((s, i) => arms.map((_, n) => ({ s, i, arm: arms[(i + n) % arms.length] })))
    .filter(job => !done.some(r => r.id === job.s.id && r.arm === job.arm));
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (jobs.length) {
      const { s, i, arm } = jobs.shift()!;
      const material = materialFor(arm)[i].map(hit => {
        const text = arm === "C" ? hit.provider : hit.hybrid;
        assert(text);
        return text;
      });
      // Replay by call position. A retry cannot see any new evidence beyond the recording.
      let index = 0;
      const row = await evaluate({ ...s, memory: undefined, lookup: async () =>
        material[Math.min(index++, material.length - 1)] }, model, arm, arms.indexOf(arm) + 1);
      await appendFile(file, JSON.stringify(row) + "\n");
      done.push(row);
      if (done.length % 20 === 0 || row.error) console.log("已作答", done.length, row.error ?? "");
    }
  }));
}

async function grade() {
  const rows = await jsonLines<RecordRow>(dir + "/chat.jsonl");
  assert.equal(rows.length, replays.length * arms.length);
  assert(rows.every(r => !r.error && r.result));
  const cards = [...anchors, ...chatCards(rows), ...diagnosticCards(rows)];
  const parts = [dir + "/even", dir + "/odd"];
  await Promise.all(parts.map(async (part, p) => {
    await mkdir(part, { recursive: true });
    await judge(part, readWorkerEnv(), cards.filter((_, i) => i % parts.length === p));
  }));
  const lines = await Promise.all(parts.map(part => Bun.file(part + "/judgments.jsonl").text()));
  await Bun.write(dir + "/judgments.jsonl", lines.join(""));
}

async function report() {
  const cfg = await Bun.file(dir + "/config.json").json();
  const rows = await jsonLines<RecordRow>(dir + "/chat.jsonl");
  const raw = await jsonLines<Verdict>(dir + "/judgments.jsonl");
  const verdicts = new Map(raw.map(v => [v.key, v]));
  const cards = [...anchors, ...chatCards(rows), ...diagnosticCards(rows)];
  assert.equal(rows.length, arms.length * replays.length);
  for (const card of cards) {
    const j = verdicts.get(card.key);
    assert(j?.score != null && j.reason && j.model === cfg.judge && j.kind === card.kind, card.key);
  }
  const pass = (key: string) => verdicts.get(key)!.score! >= 0.8;
  const calibrated = anchors.filter(c => pass(c.key) === c.anchor).length;
  const checks = rows.map(row => {
    const t = row.result!, key = chatKey(row);
    const valid = !row.error && !t.critical.length && !t.phases.execution.length && t.audit.ok &&
      !!t.calls.length && t.calls.every(c => c.toolName === "recall_memory") && t.validArguments.every(v => v === true);
    const known = !replays.find(s => s.id === row.id)!.expectUnknown;
    const match = valid && !t.phases.delivery.length;
    const supported = pass("support/" + key);
    const grounded = pass("grounding/" + key);
    const correct = match && supported && grounded && pass(key);
    return { arm: row.arm, id: row.id, known, match, supported, grounded, correct, formatted: correct && !t.errors.length,
      answer: t.answer, calls: t.calls.length, issues: t.errors, reasons: [key, "support/" + key, "grounding/" + key]
        .filter(k => !pass(k)).map(k => verdicts.get(k)!.reason) };
  });
  const materialFor = await materialByArm();
  const summary = arms.map(arm => {
    const data = rows.filter(r => r.arm === arm);
    assert.equal(new Set(data.map(d => d.id)).size, replays.length);
    const group = checks.filter(c => c.arm === arm);
    const known = group.filter(c => c.known);
    const searches = materialFor(arm).flat();
    return { arm, known: known.length, supported: known.filter(c => c.supported).length,
      unknown: group.filter(c => !c.known && c.correct).length, match: group.filter(c => c.match).length,
      correct: group.filter(c => c.correct).length, formatted: group.filter(c => c.formatted).length,
      search: distribution(searches.map(s => s.ms)), timeouts: searches.filter(s => s.ms >= 3000).length,
      generation: distribution(data.map(r => r.result?.totalMs)),
      usage: budget(data.flatMap(r => r.result?.usage ?? []), cfg.primary, cfg.prices) };
  });
  const judgeCost = budget(raw.flatMap(j => j.usage.map(u => ({ input: u.prompt_tokens, output: u.completion_tokens,
    cached: u.prompt_tokens_details?.cached_tokens }))), cfg.judge, cfg.prices);
  await Bun.write(dir + "/reviews.json", JSON.stringify({ calibrated, summary, judgeCost, checks }, null, 2));
  console.table(summary.map(s => ({ ...s, usage: s.usage.tokens, generation: s.generation.p50, search: s.search.p50 })));
  assert.equal(calibrated, anchors.length);
}

switch (stage) {
  case "rrf":
  case "siliconflow":
  case "tei": await record(stage); break;
  case "answer": await answer(); break;
  case "grade": await grade(); break;
  case "report": await report(); break;
  default: throw Error("Expected rrf, tei, siliconflow, answer, grade or report");
}
