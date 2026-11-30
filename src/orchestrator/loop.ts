import { stepCountIs, streamText } from "ai";
import type { LanguageModel, ModelMessage, SystemModelMessage, ToolSet } from "ai";
import type { NewMessage } from "../db/schema";

type Context = { instructions: SystemModelMessage[]; messages: ModelMessage[]; tools: ToolSet };

export async function orchestrate(
  model: LanguageModel,
  context: Context,
  sessionId: string,
  signal: AbortSignal,
  delta: (text: string) => Promise<void>,
  persistToolStep?: (rows: NewMessage[]) => Promise<void>,
): Promise<NewMessage[]> {
  const rows: NewMessage[] = [];
  let finished = false;
  const result = streamText({
    model,
    instructions: context.instructions,
    messages: context.messages,
    tools: context.tools,
    toolOrder: Object.keys(context.tools),
    abortSignal: signal,
    stopWhen: stepCountIs(3),
    prepareStep: ({ stepNumber }) => stepNumber >= 2 ? { activeTools: [], toolChoice: "none" } : undefined,
    providerOptions: {
      openai: { parallelToolCalls: false },
      ark: { parallelToolCalls: false },
      anthropic: { disableParallelToolUse: true, cacheControl: { type: "ephemeral" } },
    },
    toolCallConcurrency: 1,
    maxRetries: 0,
    streamRetries: 0,
    timeout: { totalMs: 45_000, chunkMs: 12_000 },
    maxOutputTokens: 2048,
    onError: () => {},
    async onStepEnd(step) {
      const stepRows: NewMessage[] = [];
      const results = new Map<string, unknown>(step.toolResults.map((part) => [
        part.toolCallId, { type: "json", value: part.output ?? null },
      ]));
      for (const part of step.content) {
        if (part.type === "tool-error") results.set(part.toolCallId, { type: "error-text", value: "Tool could not complete" });
      }
      const paired = step.toolCalls.filter(({ toolCallId }) => results.has(toolCallId));
      const status = "done" as const;
      if (step.text || paired.length) stepRows.push({
        sessionId, role: "assistant", status, content: step.text || null,
        toolCalls: paired.length
          ? paired.map(({ toolCallId, toolName, input }) => ({ toolCallId, toolName, input }))
          : null,
      });
      for (const { toolCallId, toolName } of paired) stepRows.push({
        sessionId, role: "tool", status, toolCallId, toolName, content: JSON.stringify(results.get(toolCallId)),
      });
      if (stepRows.some(({ role }) => role === "tool")) await persistToolStep?.(stepRows);
      rows.push(...stepRows);
    },
    onEnd() { finished = true; },
  });

  let complete = false;
  for await (const part of result.stream) {
    signal.throwIfAborted();
    if (part.type === "text-delta" && part.text) await delta(part.text);
    if (part.type === "error") throw part.error;
    if (part.type === "abort") throw new DOMException("Stream aborted", "AbortError");
    if (part.type === "finish") {
      complete = !["error", "interrupted", "content-filter"].includes(part.finishReason);
    }
  }
  signal.throwIfAborted();
  if (!finished || !complete) throw new Error("Model stream did not finish");
  return rows;
}
