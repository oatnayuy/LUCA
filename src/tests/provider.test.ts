import { expect, test } from "bun:test";
import { generateText } from "ai";
import { summarizeWith } from "../context/compactor";
import type { Message } from "../db/schema";
import { createModels } from "../llm/provider";
import type { GatewayEnv } from "../config/env";

test("compatible requests merge system messages and bound archived tool output for summaries", async () => {
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    requests.push(await request.json());
    return Response.json({
      id: "fixture", model: "fixture", object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({
        constraintsAndPreferences: "constraints", decisionsAndCompletedWork: "decisions", unresolvedWork: "open",
      }) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  } });
  try {
    const env: GatewayEnv = {
      DATABASE_URL: "postgres://localhost", REDIS_URL: "redis://localhost", REDIS_PREFIX: "fixture",
      LANGFUSE_BASE_URL: "http://localhost", PORT: 3000, HOST: "127.0.0.1", AUTH_SECRET: "fixture",
      LLM_PRIMARY_MODEL: "compatible:fixture", LLM_FALLBACK_MODEL: "compatible:fixture",
      OPENAI_COMPATIBLE_BASE_URL: server.url.origin, OPENAI_COMPATIBLE_API_KEY: "fixture",
      ARK_BASE_URL: server.url.origin, HONCHO_WORKSPACE_ID: "fixture", HONCHO_API_KEY: "fixture",
      CONTEXT_THRESHOLD_TOKENS: 80000, KEEP_RECENT_TOKENS: 20000,
    };
    const model = createModels(env).primary;
    await generateText({ model, instructions: [
      { role: "system", content: "first" },
      { role: "system", content: "second", providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } },
    ], prompt: "hello" });
    expect(requests[0].messages.filter(({ role }) => role === "system")).toEqual([
      { role: "system", content: "first\n\nsecond" },
    ]);

    const content = "A".repeat(2500) + "removed-tail";
    const row: Message = {
      id: crypto.randomUUID(), sessionId: crypto.randomUUID(), seq: 1n, role: "tool", content,
      toolCallId: "call", toolName: "research", toolCalls: null, status: "done",
      isCompacted: false, createdAt: new Date(),
    };
    expect(await summarizeWith(model)("", [row])).toContain("[未解决事项]");
    const prompt = requests[1].messages.find(({ role }) => role === "user")!.content;
    expect(prompt).toContain("[tool result truncated]");
    expect(prompt).not.toContain("removed-tail");
    expect(prompt).toContain("A".repeat(2000));
    expect(row.content).toBe(content);
  } finally {
    await server.stop(true);
  }
});
