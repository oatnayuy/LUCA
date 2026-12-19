import { expect, test } from "bun:test";
import { recallContext, renderEvidence } from "../memory/recall";
import { decodeEvidence, renderRecall } from "../memory/hindsight/evidence";
import { createHindsightAdapter } from "../memory/hindsight";
import { forLiveRecall, replays } from "../../scripts/agent-eval/replay";
import { queryCards } from "../../scripts/agent-eval/judge";
import { runTurn } from "../../scripts/conversation-eval/run";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";

test("hybrid baseline rescues late evidence from a crowded result window", () => {
  const filler = Array.from({ length: 65 }, (_, i) => ({ text: "展厅甲正在布展 " + i + "x".repeat(55) }));
  const result = renderEvidence("展厅甲和展厅乙的开门时间", decodeEvidence({
    results: [...filler, { text: "展厅甲开门时间为九点" }, { text: "展厅乙开门时间为十点" }],
  }), "hybrid");
  expect(result.length).toBeLessThanOrEqual(2000);
  expect(result).toContain("九点");
  expect(result).toContain("十点");
  expect(result.split("\n").filter(line => line.includes("布展")).every(line => line.endsWith("x".repeat(55)))).toBe(true);
});

test("provider order retains visibility, de-duplication and the same packing limit", () => {
  const rows = decodeEvidence({ results: [
    { text: "hidden", tags: ["withdrawn:x"] }, { text: "first" }, { text: "first" },
    { text: "specific match" }, { text: "z".repeat(2500) },
  ] });
  const query = "specific match";
  expect(renderEvidence(query, rows, "hybrid")).toStartWith("specific match\nfirst\n");
  const text = renderEvidence(query, rows);
  expect(text).toStartWith("first\nspecific match\nz");
  expect(text).toHaveLength(2000);
  expect(text).not.toContain("hidden");
});

test("a shared subject can recover identity from a verbatim linked claim, never from an unrelated source", () => {
  const record = { type: "observation", text: "Morgan maintains the east annex.", entities: ["Morgan"], source_fact_ids: ["a"] };
  const results = [record];
  const source = "The archivist Morgan, a member of team Red, maintains the east annex.";
  expect(renderRecall("Morgan annex", { results, source_facts: { a: { text: source } } })).toContain(source);
  expect(renderRecall("Morgan annex", { results, source_facts: { a: { text: "Morgan inspected a different annex." } } }))
    .not.toContain("inspected");
});

test("both passes use the broad candidate budget, with different ranking and unchanged visibility", async () => {
  const requests: { path: string; size: number; prefer: boolean }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json();
    requests.push({ path: new URL(req.url).pathname, size: body.max_tokens, prefer: body.prefer_observations });
    return Response.json({ results: [
      { text: "撤回", tags: ["withdrawn:x"] }, { text: "过往", tags: ["past:y"] }, { text: "当前" },
    ] });
  } });
  try {
    const store = createHindsightAdapter({ baseURL: server.url.origin })("isolated");
    expect(await recallContext(store, "资料")).toBe("当前");
    expect(await recallContext(store, "更多资料", false, true)).toBe("当前");
    expect(requests[1].path).toBe(requests[0].path);
    expect(requests.map(r => [r.size, r.prefer])).toEqual([[4096, true], [4096, false]]);
    const history = await recallContext(store, "沿革", true, true);
    expect(history).toContain("[historical] 过往");
    expect(history).not.toContain("撤回");
    const baseline = createHindsightAdapter({ baseURL: server.url.origin, candidateTokens: 900 })("isolated");
    await recallContext(baseline, "资料");
    await recallContext(baseline, "更多资料", false, true);
    expect(requests.slice(-2).map(r => [r.size, r.prefer])).toEqual([[900, true], [4096, false]]);
  } finally { await server.stop(true); }
});

test("the live arm uses both actual queries and never supplies the fixed recording or answer key", async () => {
  const queries: unknown[] = [];
  const question = { ...replays[0], memory: "FIXED-RECORDING", goal: "REFERENCE-ONLY",
    async lookup(...args: [string, boolean, boolean]) {
      queries.push(args);
      return queries.length === 1 ? "Partial match" : "Additional match";
    } };
  const search = (input: object) => modelStream(call("recall_memory", input), finish("tool-calls"));
  const model = new MockLanguageModelV4({ doStream: [
    search({ query: "first" }), search({ query: "refined", includeHistory: true }), reply("未知"),
  ] });
  const result = await runTurn(question, model);
  expect(queries).toEqual([["first", false, false], ["refined", true, true]]);
  const prompt = JSON.stringify(model.doStreamCalls[2].prompt);
  expect(prompt).toContain("Additional match");
  expect(prompt).not.toMatch(/FIXED-RECORDING|REFERENCE-ONLY/);
  expect(model.doStreamCalls[2].tools?.some(t => t.name === "recall_memory")).toBe(false);
  expect(result.phases.format).toEqual([]);
  expect(result.phases.delivery.length).toBeGreaterThan(0);
  const cards = queryCards([{ ...question, arm: "test", round: 1, result }]);
  expect(JSON.parse(cards[0].input).siblingQueries).toEqual([{ query: "refined", includeHistory: true }]);
  expect(JSON.parse(cards[1].input).siblingQueries).toEqual([{ query: "first" }]);
  expect(JSON.stringify(cards)).not.toMatch(/Additional match|Partial match|REFERENCE-ONLY/);
  expect(replays.filter(s => s.expectUnknown)).toHaveLength(7);
  expect(replays.map(forLiveRecall).filter(s => s.expectUnknown)).toHaveLength(4);
});
