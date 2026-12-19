import { budget, type Prices } from "./metrics";
import type { ModelCall } from "./model-usage";
import type { HsUsage } from "./hs-usage";
import type { DreamCall } from "./dream-report";
import type { Verdict } from "./judge";
import type { RecallReport } from "./recall-metrics";

// Aggregating the gateway, chat and worker detail tables would double count
// the same SDK calls. Only the independent Python and Hindsight calls are extra.
export function usageReport(prices: Prices, sdk: ModelCall[], judgments: Verdict[], banks: HsUsage[],
  recall?: RecallReport, dream: DreamCall[] = [], missingDreamJudge = 0) {
  const groups = new Map<string, ModelCall[]>();
  function add(call: ModelCall) {
    const key = JSON.stringify([call.suite, call.model]);
    const group = groups.get(key) ?? [];
    group.push(call);
    groups.set(key, group);
  }
  sdk.forEach(add);
  const missingJudges = missingDreamJudge + judgments.filter(j => !j.usage?.length).length;
  for (const j of judgments) for (const u of j.usage ?? []) {
    add({ suite: "主评审", model: j.model, input: u.prompt_tokens, output: u.completion_tokens,
      cached: u.prompt_tokens_details?.cached_tokens });
  }
  const unique = [...new Map(banks.map(r => [r.id, r])).values()];
  const missingBanks = unique.filter(b => b.kind === "missing").length;
  for (const b of unique) {
    if (b.kind === "missing") continue;
    add({ ...b, suite: b.kind === "llm" ? "Hindsight" : b.kind === "embedding" ? "向量" : "重排" });
  }
  for (const c of dream) {
    if (c.kind === "DeepEval") add({ ...c, suite: "整理评审" });
    else if (c.kind === "HS rerank") add({ ...c, suite: "重排" });
    else if (c.kind.startsWith("HS ") || c.kind === "向量") add({ ...c, suite: c.kind === "向量" ? "向量" : "Hindsight" });
  }
  const rows = [...groups.values()].map(calls => {
    const { model, suite } = calls[0];
    return { ...budget(calls, model, prices), suite };
  });
  if (recall) rows.push({ ...recall.judgeCost, suite: "召回评审" });
  rows.sort((a, b) => a.suite.localeCompare(b.suite) || a.model.localeCompare(b.model));
  function totals(selected: typeof rows, complete: boolean) {
    const priced = selected.filter(r => !r.example && r.cost != null);
    const sum = (key: "input" | "output" | "tokens" | "cached") =>
      complete && selected.length && selected.every(r => r[key] != null)
        ? selected.reduce((n, r) => n + r[key]!, 0) : null;
    return { groups: selected.length, calls: selected.reduce((n, r) => n + r.count, 0), pricedGroups: priced.length,
      pricedSubtotal: priced.length ? priced.reduce((n, r) => n + r.cost!, 0) : null,
      input: sum("input"), output: sum("output"), tokens: sum("tokens"), cached: sum("cached") };
  }
  // A missing reranker counter must not hide the observed GPT token count.
  const gpt = totals(rows.filter(r => r.model.startsWith("gpt-")), true);
  return { rows, missingBanks, missingJudges, gpt, ...totals(rows, !!sdk.length && !missingBanks && !missingJudges) };
}
