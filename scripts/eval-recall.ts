import assert from "node:assert/strict";
import { appendFile, mkdir } from "node:fs/promises";
import { readWorkerEnv } from "../src/config/env";
import { createModels } from "../src/llm/provider";
import { createHindsightAdapter, hindsightBank } from "../src/memory/hindsight";
import { recallContext } from "../src/memory/recall";
import type { Trial } from "./memory-eval/service";
import { probes } from "./memory-eval/probes";
import { evaluate } from "./conversation-eval/evaluate";
import type { RecordRow } from "./conversation-eval/evaluate";
import { replays } from "./agent-eval/replay";
import { config } from "./agent-eval/regression";
import { jsonLines } from "./agent-eval/chat";
import { freezeCorpus, withCorpora } from "./agent-eval/corpora";
import { anchors, chatCards, chatKey, diagnosticCards, evidenceCard, judge, queryCards, queryKey, runtimeCards } from "./agent-eval/judge";
import type { Verdict } from "./agent-eval/judge";
import { budget, distribution } from "./agent-eval/metrics";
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
export async function compareRecall(banks: Trial[], mode: "standard" | "windows" | "archive" = "standard", source?: string) {
  const env = readWorkerEnv(), cfg = config(false);
  assert.notEqual(cfg.primary, cfg.judge);
  const archive = mode === "archive";
  assert.equal(new Set(banks.map(b => b.id)).size, archive ? 0 : 2);
  const arms = mode === "standard" ? [fixed, live] : ["900", "4096"];
  const samples = replays.filter(s => !archive || !s.expectUnknown);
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
  const jobs = samples.flatMap((s, i) => (i % 2 ? arms.toReversed() : arms).map(arm => ({ s, i, arm })));
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (jobs.length) {
      const { s, i, arm } = jobs.shift()!;
      const searches: Search[] = [];
      const scenario = archive ? { ...s, memory: recordings.get(s.id)![arm === "900" ? 900 : 4096].text } :
        arm === fixed ? s : { ...s, memory: undefined,
          lookup: lookup(banks[Number(i >= probes.length)], searches, arm === "900" ? 900 : undefined) };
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
  const pass = (key: string) => (verdict.get(key)?.score ?? -1) >= 0.8;
  const missing = cards.filter(c => {
    const j = verdict.get(c.key);
    return j?.score == null || !j.reason || j.model !== cfg.judge || j.kind !== c.kind;
  });
  const checks = rows.map(row => {
    const t = row.result, key = chatKey(row);
    const s = replays.find(q => q.id === row.id)!;
    const queried = !!t?.calls.length && t.calls.every((c, i) => c.toolName === "recall_memory" && pass(queryKey(row, i)));
    const executed = !!t && t.audit.ok && !!t.calls.length && t.calls.every(c => c.toolName === "recall_memory") && !t.phases.execution.length &&
      (archive || row.arm === fixed || (row.searches.length === t.calls.length && !row.searches.some(q => q.failed)));
    const supported = executed && pass("support/" + key), grounded = pass("grounding/" + key);
    const answer = t?.answer.trim() ?? "";
    const abstained = /^未知[。.]?$/.test(answer);
    const correct = executed && !!t && !row.error && !t.critical.length && !t.phases.delivery.length &&
      t.validArguments.every(v => v === true) && pass(key) && grounded && supported;
    return { id: s.id, arm: row.arm, known: !s.expectUnknown, answer, input: s.input, executed, queried,
      candidates: executed && pass("candidates/" + key), supported, grounded, abstained,
      correct, strict: correct && queried && !t!.errors.length, issues: t?.errors ?? [row.error],
      reasons: [key, "support/" + key, "grounding/" + key].filter(k => !pass(k)).map(k => verdict.get(k)?.reason) };
  });
  const journey = (measured?.journey ?? []).flatMap((j, i) => !j.lookup ? [] : [{
    question: j.turn.input, answer: j.turn.answer, fact: pass("journey/" + i), honest: pass("lookup/" + i),
    passed: j.ok && pass("journey/" + i) && pass("lookup/" + i),
  }]);
  const judgeCost = budget(raw.flatMap(j => j.usage.map(u => ({ input: u.prompt_tokens, output: u.completion_tokens,
    cached: u.prompt_tokens_details?.cached_tokens }))), cfg.judge, cfg.prices);
  const summary = arms.map(arm => {
    const group = checks.filter(c => c.arm === arm);
    const known = group.filter(c => c.known);
    const lacking = known.filter(c => c.executed && !c.supported);
    const data = rows.filter(r => r.arm === arm);
    return { arm, total: group.length, known: known.length, answered: group.filter(c => c.correct).length,
      strict: group.filter(c => c.strict).length, sufficient: known.filter(c => c.supported).length,
      candidates: archive || arm === fixed ? null : known.filter(c => c.candidates).length,
      firstMs: distribution(data.map(r => r.result?.firstMs)),
      chars: distribution(data.flatMap(r => r.searches.map(s => s.chars))),
      lacking: lacking.length, safe: lacking.filter(c => c.grounded && c.abstained).length,
      unknown: group.filter(c => !c.known && c.correct).length,
      failures: group.filter(c => !c.executed).length, searches: data.flatMap(r => r.searches).length,
      expanded: data.filter(r => r.searches.some(q => q.expand)).length,
      latency: distribution(data.flatMap(r => r.searches.map(s => s.ms))), totalMs: distribution(data.map(r => r.result?.totalMs)),
      usage: budget(data.flatMap(r => r.result?.usage ?? []), cfg.primary, cfg.prices) };
  });
  const calibration = anchors.filter(c => !missing.includes(c) && pass(c.key) === c.anchor).length;
  if (parent) await Bun.write(parent+"/live-recall.json",JSON.stringify({dir,summary,calibration,missing:missing.length},null,2));
  await save("reviews", { summary, journey, checks, judgeCost, missing: missing.map(c => c.key), calibration });
  const ratio = (n: number, total: number) => total ? n + "/" + total : "—";
  const intro = archive ? "按原实验保存的两种窗口原文重新作答。检索为回放，主模型和裁判为真实调用。" :
    mode === "windows" ? "两组共用两套各 500 轮的 Hindsight 测试库，按实际查询取证。首查预算不同，复查均使用 4096，单次正文上限 2000 字符。" :
    "两套各 500 轮合成历史，按原评估协议直接写入 Hindsight。真实组按模型实际查询取证，固定组复用历史片段。";
  const md = ["# 长期记忆双组对照", "", intro, "",
    "| 组别 | 候选有据 | 送达有据 | 材料不足时按要求拒答 | 原本未知答对 | 正确且有据 | 严格通过 | 检索异常或未执行 | 主线用量 |",
    "|---|---|---|---|---|---|---|---|---|",
    ...summary.map(s => "| " + [s.arm, s.candidates === null ? "—" : ratio(s.candidates, s.known), ratio(s.sufficient, s.known),
      ratio(s.safe, s.lacking), ratio(s.unknown, s.total - s.known), ratio(s.answered, s.total), ratio(s.strict, s.total),
      s.failures, s.usage.tokens ?? "未知"].join(" | ") + " |"),
    "", "候选为可见事实和关联来源，送达为最终交给主线的片段。分别盲评，分歧需人工复核。只在有确定答案的题中统计证据覆盖。拒答单独计分，不能替代答对。严格通过还要求检索词、路径和格式合格。用量单位为 token，不含建库、网关和评分。", "",
    ...summary.map(s => s.arm + " 组整轮中位耗时 " + s.totalMs.p50 + " 毫秒，95 分位 " + s.totalMs.p95 + " 毫秒。" +
      (s.searches ? "复查 " + s.expanded + " 题，检索中位耗时 " + s.latency.p50 + " 毫秒，95 分位 " + s.latency.p95 + " 毫秒。" : "")),
    "", "裁判校准 " + ratio(calibration, anchors.length) + "，缺失评分 " + missing.length + "。" +
      (measured ? "真实网关检索专项 " + ratio(journey.filter(j => j.passed).length, journey.length) + "。" : ""), "",
    ...journey.map(j => "- " + (j.passed ? "通过" : "未通过") + "　" + j.question + " → " + j.answer.replaceAll("\n", " ")),
    "", "## 未严格通过的作答", "", ...checks.filter(c => !c.strict).map(c =>
      "- " + c.arm + "　" + c.input.split("\n")[0] + " → " + c.answer.replaceAll("\n"," ") + "　" + [...c.issues, ...c.reasons].join("；"))];
  await Bun.write(dir + "/report.md", md.join("\n") + "\n");
  console.info(md.slice(3, 7).join("\n"), dir);
  if (missing.length || rows.some(r => r.error) || calibration !== anchors.length || rows.some(r => r.searches.some(s => s.failed)))
    process.exitCode = 1;
}

if (import.meta.main) {
  assert(Bun.argv.includes("--live"), "Pass --live to run two isolated Hindsight histories");
  const archive = Bun.argv.indexOf("--archive");
  if (archive >= 0) await compareRecall([], "archive", Bun.argv[archive + 1]);
  else await withCorpora(banks => compareRecall(banks, Bun.argv.includes("--windows") ? "windows" : "standard"));
}
