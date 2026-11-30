import { expect, test } from "bun:test";
import { tool } from "ai";
import { z } from "zod";
import { routeStream } from "../llm/provider";
import { orchestrate } from "../orchestrator/loop";
import { MockLanguageModelV4, call, finish, modelStream, reply } from "./model";
import type { ModelMessage, SystemModelMessage } from "ai";

const prompt = {
  instructions: [{ role: "system", content: "Test instructions" }] satisfies SystemModelMessage[],
  messages: [{ role: "user", content: "Ping twice, then answer." }] satisfies ModelMessage[],
};

test("the third orchestration step responds with tools disabled", async () => {
  let executions = 0;
  const quick_ping = tool({ inputSchema: z.object({}), execute: () => { executions++; return "pong"; } });
  const model = new MockLanguageModelV4({
    doStream: [
      modelStream(call("quick_ping", {}), finish("tool-calls")),
      modelStream(call("quick_ping", {}), finish("tool-calls")),
      reply("pong twice"),
    ],
  });
  const deltas: string[] = [];
  const rows = await orchestrate(model, { ...prompt, tools: { quick_ping } }, "session", new AbortController().signal,
    async (text) => { deltas.push(text); });
  expect(model.doStreamCalls).toHaveLength(3);
  expect(model.doStreamCalls[2].tools).toBeUndefined();
  expect(executions).toBe(2);
  expect(rows.map(({ role }) => role)).toEqual(["assistant", "tool", "assistant", "tool", "assistant"]);
  expect(deltas).toEqual(["pong twice"]);
});

test("fallback switches on first-token timeout and preserves earlier tool effects on step error", async () => {
  const signal = new AbortController().signal;
  for (const failAfterTool of [false, true]) {
    let executions = 0;
    const quick_ping = tool({ inputSchema: z.object({}), execute: () => { executions++; return "pong"; } });
    const primary = new MockLanguageModelV4({ async doStream() {
      if (failAfterTool && !executions) return modelStream(call("quick_ping", {}), finish("tool-calls"));
      if (failAfterTool) return modelStream({ type: "error", error: new Error("model unavailable") });
      return modelStream(500, finish());
    } });
    const fallback = new MockLanguageModelV4({ doStream: reply("backup") });

    const rows = await orchestrate(routeStream(primary, fallback, {}, { firstTokenMs: 70 }),
      { ...prompt, tools: { quick_ping } }, "session", signal, async () => {});
    expect(executions).toBe(failAfterTool ? 1 : 0);
    expect(primary.doStreamCalls).toHaveLength(failAfterTool ? 2 : 1);
    expect(fallback.doStreamCalls).toHaveLength(1);
    expect(rows.at(-1)?.content).toBe("backup");
    if (failAfterTool) expect(fallback.doStreamCalls[0].prompt.some(({ role }) => role === "tool")).toBe(true);
  }
});

test("reasoning deltas release the first-token deadline without switching models", async () => {
  const primary = new MockLanguageModelV4({ doStream: modelStream(
    { type: "reasoning-start", id: "thought" },
    { type: "reasoning-delta", id: "thought", delta: "thinking" },
    120, { type: "reasoning-end", id: "thought" },
    { type: "text-start", id: "answer" }, { type: "text-delta", id: "answer", delta: "done" },
    { type: "text-end", id: "answer" }, finish(),
  ) });
  const fallback = new MockLanguageModelV4({ doStream: reply("backup") });
  const rows = await orchestrate(routeStream(primary, fallback, {}, { firstTokenMs: 50 }),
    { ...prompt, tools: {} }, "fixture", new AbortController().signal, async () => {});
  expect(rows.at(-1)?.content).toBe("done");
  expect(fallback.doStreamCalls).toHaveLength(0);
});
