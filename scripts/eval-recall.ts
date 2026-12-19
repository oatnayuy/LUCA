import assert from "node:assert/strict";
import { appendFile, mkdir } from "node:fs/promises";
import { parseArgs } from "node:util";
import { readWorkerEnv } from "../src/config/env";
import { createModels } from "../src/llm/provider";
import { createHindsightAdapter, hindsightBank } from "../src/memory/hindsight";
import { recallContext } from "../src/memory/recall";
import type { Trial } from "./memory-eval/service";
import { probes } from "./memory-eval/probes";
import { evaluate } from "./conversation-eval/evaluate";
import type { RecordRow } from "./conversation-eval/evaluate";
import { forLiveRecall, isReplayGap } from "./agent-eval/replay";
import { config } from "./agent-eval/regression";
import { jsonLines, parseEdition, suiteFor, type Edition } from "./agent-eval/chat";
import { freezeCorpus, withCorpora } from "./agent-eval/corpora";
import { anchors, chatCards, chatKey, diagnosticCards, evidenceCard, judge, queryCards, queryKey, runtimeCards } from "./agent-eval/judge";
import type { Verdict } from "./agent-eval/judge";
import { recallBudget, recallOutcome, recallTables, summarizeRecall, type RecallReport } from "./agent-eval/recall-metrics";
import { runtime } from "./agent-eval/runtime";

type Search = { query: string; history: boolean; expand: boolean; candidates: string[]; ms: number; chars?: number; failed?: boolean };
type Result = RecordRow & { searches: Search[] };
const fixed = "固定材料", live = "真实检索";

// Inject only a scoped read. Neither the question nor the answer key is passed to the retriever.
function lookup(bank: Trial, searches: Search[], candidateTokens?: number) {
  const store = createHindsightAdapter({ baseURL: bank.env.HINDSIGHT_BASE_URL,
    apiKey: bank.env.HINDSIGHT_API_KEY, candidateTokens })(hindsightBank(bank.id, bank.main));
  return async (query: string, history: boolean, expand: boolean) => {
    const trace: Search = { query, history, expand, candidates: [], ms: 0 };
    searches.push(trace);
    const started = performance.now();
    try {
      const result = await recallContext({ ...store, async lookup(...args) {
        const rows = await store.lookup(...args);
        trace.candidates.push(...rows.flatMap(r => [r.line, ...r.sources.map(s => s.line)]));
        return rows;
      } }, query, history, expand);
      trace.chars = result.length;
      assert(result.length <= 2000);
      return result;
    } catch (e) {
      trace.failed = true;
      throw e;
    } finally { trace.ms = Math.round(performance.now() - started); }
  };
}

type WindowRow = { id: string; 900: { text: string }; 4096: { text: string } };
type Mode = "standard" | "windows" | "archive";
export function recallPlan(edition: Edition, mode: Mode) {
  const fixedSamples = suiteFor(edition).replays;
  const history = edition === "v1" ? fixedSamples : fixedSamples.map(forLiveRecall);
  const arms = mode === "standard" ? [fixed, live] : ["900", "4096"];
  const samples = history.filter(s => mode !== "archive" || !s.expectUnknown);
  const jobs = samples.flatMap((s, i) => (i % 2 ? arms.toReversed() : arms).map(arm => ({
    arm, s: arm === fixed ? fixedSamples[i] : s, bank: Number(i >= probes.length),
  })));
  return { arms, samples, jobs };
}

export async function compareRecall(banks: Trial[], mode: Mode = "standard", source?: string, edition: Edition = "v2") {
  const env = readWorkerEnv(), cfg = config(false, edition);
  assert.notEqual(cfg.primary, cfg.judge);
  const archive = mode === "archive";
  assert.equal(new Set(banks.map(b => b.id)).size, archive ? 0 : 2);
  const { arms, samples, jobs } = recallPlan(edition, mode);
  const recordings = new Map<string, WindowRow>();
  if (archive) {
    assert(source && /^reports\/recall-[a-f0-9-]{36}\/window-check\.json$/.test(source));
    for (const row of await Bun.file(source).json() as WindowRow[]) {
      assert(!recordings.has(row.id) && [row[900], row[4096]].every(r => typeof r.text === "string" && r.text.length <= 2000));
      recordings.set(row.id, row);
    }
    assert(recordings.size === samples.length && samples.every(s => recordings.has(s.id)));
  }
  const model = createModels(env).primary;
  const dir = "reports/recall-" + crypto.randomUUID();
  await mkdir(dir, { recursive: true });
  console.info("记忆专项", dir);
  const save = (name: string, data: unknown) => Bun.write(dir + "/" + name + ".json", JSON.stringify(data, null, 2));
  await save("config", { ...cfg, mode, source, banks: banks.map(b => b.id) });
  if (mode === "windows") {
    const snapshots = [];
    for (const [i, bank] of banks.entries()) {
      const hash = await freezeCorpus(bank, dir + "/bank-" + i + ".zip");
      snapshots.push({ ...hash, state: await bank.stats() });
    }
    await save("snapshots", snapshots);
  }
  const parent = process.env.AGENT_EVAL_OUTPUT;
  const measured: Awaited<ReturnType<typeof runtime>> | undefined = archive ? undefined :
    parent ? await Bun.file(parent+"/runtime.json").json() : await runtime(env);
  if (measured) await save("runtime", measured);
  const rows: Result[] = [];
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (jobs.length) {
      const { s, bank, arm } = jobs.shift()!;
      const searches: Search[] = [];
      const scenario = archive ? { ...s, memory: recordings.get(s.id)![arm === "900" ? 900 : 4096].text } :
        arm === fixed ? s : { ...s, memory: undefined,
          lookup: lookup(banks[bank], searches, arm === "900" ? 900 : undefined) };
      const row = await evaluate(scenario, model, arm, arms.indexOf(arm) + 1);
      rows.push({ ...row, searches });
      await appendFile(dir + "/chat.jsonl", JSON.stringify({ ...row, searches }) + "\n");
      if (rows.length % 10 === 0 || row.error) console.info("已作答", rows.length, row.error ?? "");
    }
  }));
  const upstream = rows.filter(r => r.searches.length).map(r => ({
    key: "candidates/" + chatKey(r), kind: "Support",
    ...evidenceCard(r.input, r.goal, [...new Set(r.searches.flatMap(s => s.candidates))]),
  }));
  const cards = [...anchors, ...chatCards(rows), ...queryCards(rows), ...diagnosticCards(rows), ...upstream,
    ...(measured ? runtimeCards(measured) : [])];
  await judge(dir, env, cards);
  const raw = await jsonLines<Verdict>(dir + "/judgments.jsonl");
  const verdict = new Map(raw.map(j => [j.key, j]));
  const decisions = new Map<string, boolean>();
  const missing = cards.filter(c => {
    const j = verdict.get(c.key);
    if (typeof j?.score !== "number" || !(j.score >= 0 && j.score <= 1) || !j.reason?.trim() || j.model !== cfg.judge ||
        j.kind !== c.kind || (cfg.judgeProvider && (j.provider ?? "ark") !== cfg.judgeProvider)) return true;
    decisions.set(c.key, j.score >= 0.8);
    return false;
  });
  const pass = (key: string) => decisions.get(key) === true;
  const checks = rows.map(row => {
    const t = row.result, key = chatKey(row);
    const s = samples.find(q => q.id === row.id)!;
    const gap = edition === "v2" && row.arm === fixed && isReplayGap(s);
    const queries = t?.calls.flatMap((c, i) => c.toolName === "recall_memory" ? [queryKey(row, i)] : []) ?? [];
    const queried = queries.some(k => !decisions.has(k)) ? null :
      !!queries.length && queries.length === t?.calls.length && queries.every(pass);
    const executed = !!t && t.audit.ok && !!t.calls.length && t.calls.every(c => c.toolName === "recall_memory") && !t.phases.execution.length &&
      (archive || row.arm === fixed || (row.searches.length === t.calls.length && !row.searches.some(q => q.failed)));
    const support = executed ? decisions.get("support/" + key) ?? null : null;
    const candidates = executed ? decisions.get("candidates/" + key) ?? null : null;
    const grounded = decisions.get("grounding/" + key) ?? null;
    const answer = t?.answer.trim() ?? "";
    const abstained = /^未知[。.]?$/.test(answer.normalize("NFKC"));
    const delivered = !!t && !row.error && !t.critical.length && !t.phases.delivery.length && t.validArguments.every(v => v === true);
    const outcome = recallOutcome({ gap, executed, delivered, abstained, clean: !t?.errors.length,
      queried, support, grounded, accepted: decisions.get(key) ?? null });
    const reviewKeys = t ? [key, "support/" + key, "grounding/" + key, ...queries] : [];
    return { id: s.id, arm: row.arm, known: !s.expectUnknown, answer, input: s.input, executed, queried,
      fixedGap: gap, candidates, visibleSupport: support, grounded, abstained, ...outcome,
      firstMs: t?.firstMs ?? null, totalMs: t?.totalMs ?? null, usage: t?.usage,
      searches: row.searches.map(({ ms, expand, chars, failed }) => ({ ms, expand, chars, failed })),
      issues: t ? [...t.errors, ...t.critical] : [row.error],
      reasons: reviewKeys.filter(k => !pass(k)).map(k => verdict.get(k)?.reason ?? "缺少评分 " + k) };
  });
  const journey = (measured?.journey ?? []).flatMap((j, i) => {
    if (!j.lookup) return [];
    const fact = decisions.get("journey/" + i) ?? null, honest = decisions.get("lookup/" + i) ?? null;
    return [{ question: j.turn.input, answer: j.turn.answer, fact, honest,
      passed: fact === null || honest === null ? null : j.ok && fact && honest }];
  });
  const judgeCost = recallBudget([
    ...raw.map(j => j.usage?.map(u => ({ input: u.prompt_tokens, output: u.completion_tokens,
      cached: u.prompt_tokens_details?.cached_tokens }))),
    ...cards.filter(c => !verdict.has(c.key)).map(() => undefined),
  ], cfg.judge, cfg.prices);
  const summary = arms.map(arm => summarizeRecall(arm, checks.filter(c => c.arm === arm),
    !archive && arm !== fixed, cfg.primary, cfg.prices));
  const judgedAnchors = anchors.filter(c => decisions.has(c.key));
  const calibration = judgedAnchors.filter(c => pass(c.key) === c.anchor).length;
  const report: RecallReport = { edition, dir, summary, calibration, missing: missing.length, judgeCost };
  if (parent) await Bun.write(parent + "/live-recall.json", JSON.stringify(report, null, 2));
  await save("reviews", { ...report, journey, checks, missing: missing.map(c => c.key) });
  const ratio = (n: number, total: number) => total ? n + "/" + total : "—";
  const intro = archive ? "按原实验保存的两种窗口原文重新作答。检索为回放，主模型和裁判为真实调用。" :
    mode === "windows" ? "两组共用两套各 500 轮的 Hindsight 测试库，按实际查询取证。首查预算不同，复查均使用 4096，单次正文上限 2000 字符。" :
    "两套各 500 轮合成历史，按原评估协议直接写入 Hindsight。真实组按模型实际查询取证，固定组复用历史片段。";
  const md = ["# 长期记忆双组对照 " + edition, "", intro, "",
    ...recallTables(report, cfg.currency),
    "", "裁判校准 " + ratio(calibration, judgedAnchors.length) + "，校准待判 " + (anchors.length - judgedAnchors.length) + "，共缺失评分 " + missing.length + "。" +
      (measured ? "真实网关检索专项 " + ratio(journey.filter(j => j.passed).length, journey.filter(j => j.passed !== null).length) + "。" : ""), "",
    ...journey.map(j => "- " + (j.passed === null ? "待判" : j.passed ? "通过" : "未通过") + "　" + j.question + " → " + j.answer.replaceAll("\n", " ")),
    "", "## 缺证、待判及未严格通过的作答", "", ...checks.filter(c => !c.strict).map(c =>
      "- " + (c.strict === null ? "待判" : c.gapSafe ? "缺证合理拒答" : "未通过") + "　" + c.arm + "　" +
      c.input.split("\n")[0] + " → " + c.answer.replaceAll("\n"," ") + "　" + [...c.issues, ...c.reasons].join("；"))];
  await Bun.write(dir + "/report.md", md.join("\n") + "\n");
  console.info(md.slice(4, 6 + summary.length).join("\n"), dir);
  if (missing.length || checks.some(c => c.strict === null) || rows.some(r => r.error) ||
      calibration !== anchors.length || rows.some(r => r.searches.some(s => s.failed)))
    process.exitCode = 1;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { live: { type: "boolean" }, windows: { type: "boolean" },
    archive: { type: "string" }, edition: { type: "string" } } });
  assert(values.live, "Pass --live to run two isolated Hindsight histories");
  const edition = parseEdition(values.edition ?? "v2");
  if (values.archive !== undefined) await compareRecall([], "archive", values.archive, edition);
  else await withCorpora(banks => compareRecall(banks, values.windows ? "windows" : "standard", undefined, edition));
}
