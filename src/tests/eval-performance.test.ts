import { expect, spyOn, test } from "bun:test";
import { streamText } from "ai";
import { createModels, routeStream } from "../llm/provider";
import type { WorkerEnv } from "../config/env";
import { cases, trials } from "../../scripts/agent-eval/chat";
import { category, contextProbes, inventory, recallPolicy, scenarioMetrics, turnMetrics } from "../../scripts/agent-eval/scenarios";
import { meter, type ModelCall } from "../../scripts/agent-eval/model-usage";
import { usageReport } from "../../scripts/agent-eval/usage-report";
import { read } from "../../scripts/agent-eval/runtime";
import { prepare, runTurn } from "../../scripts/conversation-eval/run";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";

test("scenario inventory partitions all first attempts and keeps the original repeat cohort", () => {
  const groups = inventory(trials);
  const ids = groups.flatMap(c => c.groups.flatMap(g => g.ids));
  expect(ids.sort()).toEqual(cases.map(s => s.id).sort());
  expect(groups.reduce((n, c) => n + c.attempts, 0)).toBe(trials.length);
  expect(trials.length - cases.length).toBe(48);
  for (const g of groups) expect(g.required + g.forbidden + g.optional).toBe(g.cases);
  expect(() => category({ ...cases[0], group: "unclassified" })).toThrow();
});

test("the GPT dispatch tool description fits in both scopes", async () => {
  for (const side of [false, true]) {
    const { context } = await prepare({ ...contextProbes[0], side });
    const description = context.tools.dispatch_async_task.description!;
    expect(description).toContain("replaceTaskId");
    expect(description.length).toBeLessThanOrEqual(1024);
  }
});

test("gateway first text excludes readiness, tools and empty stream deltas", async () => {
  const preamble = 'event: ready\ndata: {"generationId":"g","sessionId":"s"}\n\n' +
    'event: tool\ndata: {"name":"recall_memory"}\n\nevent: delta\ndata: {"text":""}\n\n';
  const empty = await read(new Response(preamble + 'event: failed\ndata: {}\n\n'));
  expect(empty.first).toBeUndefined();
  let visible = 0;
  const turn = await read(new Response(preamble + 'event: delta\ndata: {"text":"好"}\n\nevent: done\ndata: {}\n\n'),
    () => { visible++; });
  expect(visible).toBe(1);
  expect(turn.text).toBe("好");
  expect(turn.first).toBeLessThanOrEqual(turn.end);
});

test("the same target is checked with and without retrieval, without scoring retries twice", async () => {
  const attempts = [];
  for (const s of contextProbes) {
    const mustSearch = recallPolicy(s) === "required";
    const tools = mustSearch ? [modelStream(call("recall_memory", { query: "蓝桉读书会入场码" }), finish("tool-calls"))] : [];
    const row = await runTurn(s, new MockLanguageModelV4({ doStream: [...tools, reply("QD47")] }));
    expect(row.errors).toEqual([]);
    expect(row.usage).toHaveLength(mustSearch ? 2 : 1);
    attempts.push({ ...turnMetrics(row, "test", {}), category: category(s), id: s.id, passed: true, round: 1,
      recallPolicy: recallPolicy(s), recorded: false, path: row.calls.map(c => c.toolName) });
  }
  const missing = { ...attempts[0], ...turnMetrics(undefined, "test", {}), path: undefined, passed: false };
  const result = scenarioMetrics([...attempts, { ...missing, round: 2 }]);
  expect(result.first.passed.n).toBe(6);
  expect(result.first.tokens).toBe(8 * 13);
  expect(result.first.cached).toBeNull();
  expect(result.recall).toMatchObject({ tp: 2, tn: 4, unknown: 0 });
  expect(result.repeats.firstMs.n).toBe(0);
  expect(result.repeats.tokens).toBeNull();
  const noResponse = scenarioMetrics([missing, { ...attempts[0], recorded: true }, { ...attempts[0], recallPolicy: "optional" }]);
  expect(noResponse.recall).toMatchObject({ unknown: 1, tn: 0 });
  expect(noResponse.first.tokens).toBeNull();
});

test("OpenAI streaming carries the session cache key, preserving tool options and reporting provider usage", async () => {
  const env = { LLM_PRIMARY_MODEL: "openai:gpt-5.4-mini", LLM_FALLBACK_MODEL: "openai:gpt-5.4",
    OPENAI_API_KEY: "fixture-only" } as WorkerEnv;
  const calls: ModelCall[] = [];
  const requests: Record<string, unknown>[] = [];
  const http: { fetch(url: string, options: RequestInit): Promise<Response> } = globalThis;
  const request = spyOn(http, "fetch").mockImplementation(async (_url, init) => {
    requests.push(JSON.parse(String(init.body)));
    const base = { id: "fixture", created: 1, model: "gpt-5.4-mini-2026-03-17", object: "chat.completion.chunk" };
    const frames = [
      { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { ...base, choices: [], usage: { prompt_tokens: 1300, completion_tokens: 5, total_tokens: 1305,
        prompt_tokens_details: { cached_tokens: 1024 }, completion_tokens_details: { reasoning_tokens: 2 } } },
    ];
    return new Response(frames.map(f => "data: " + JSON.stringify(f) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  });
  try {
    const { primary, fallback } = createModels(env);
    const model = routeStream(primary, fallback, { sessionId: "cache-key" });
    const response = streamText({ model, prompt: "private prompt", maxRetries: 0, streamRetries: 0,
      telemetry: { integrations: [meter("test", c => { calls.push(c); })] },
      providerOptions: { openai: { parallelToolCalls: false } } });
    expect(await response.text).toBe("ok");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: "gpt-5.4-mini", prompt_cache_key: "cache-key",
      parallel_tool_calls: false, stream_options: { include_usage: true } });
    expect(calls).toEqual([{ suite: "test", model: "gpt-5.4-mini-2026-03-17", input: 1300, output: 5, cached: 1024, reasoning: 2 }]);
  } finally { request.mockRestore(); }
});

test("SDK, judges and memory accounting exclude duplicate rows, unpriced models and missing reports from cost totals", () => {
  const usage = { model: "gpt-5.4-mini", input: 100, cached: 40, output: 10 };
  const bank = { ...usage, kind: "llm" as const, bank: "b", id: "a" };
  const sdk = [{ ...usage, suite: "main", model: "gpt-5.4-mini-2026-03-17" }];
  const prices = { "gpt-5.4-mini": [1, 0.1, 2] as [number, number, number] };
  const summary = usageReport(prices, sdk, [{ model: usage.model, key: "a", kind: "test",
    usage: [{ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } }] }],
    [bank, bank, { ...bank, id: "b", kind: "embedding", model: "other", input: 10, output: 0, cached: 0 }],
    undefined, [{ ...usage, phase: "x", kind: "答题" }, { ...usage, phase: "x", kind: "DeepEval" }]);
  expect(summary.tokens).toBe(450);
  expect(summary.gpt).toMatchObject({ input: 400, cached: 160, output: 40, tokens: 440, calls: 4, pricedGroups: 4 });
  expect(summary.gpt.pricedSubtotal).toBeCloseTo(4 * 84 / 1e6, 10);
  expect(summary.cached).toBe(160);
  expect(summary.pricedGroups).toBe(4);
  expect(summary.rows.find(r => r.model === "other")?.cost).toBeNull();
  expect(summary.pricedSubtotal).toBeCloseTo(4 * 84 / 1e6, 10);
  expect(usageReport(prices, sdk, [], [{ ...bank, kind: "missing" }]).tokens).toBeNull();
  const unpriced = usageReport({}, sdk, [], []);
  expect(unpriced.pricedSubtotal).toBeNull();
  expect(unpriced.gpt.pricedSubtotal).toBeNull();
  expect(unpriced.rows[0]).toMatchObject({ prices: null, cost: null });
});
