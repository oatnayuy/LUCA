import { MockLanguageModelV4 } from "ai/test";
import type { ModelV4 } from "../llm/provider";

type Generated = Awaited<ReturnType<ModelV4["doGenerate"]>>;
export function generated(part: Generated["content"][number]): Generated {
  const reason = part.type === "tool-call" ? "tool-calls" : "stop";
  return { content: [part], finishReason: { unified: reason, raw: reason }, warnings: [],
    usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 } } };
}

type StreamResult = Awaited<ReturnType<ModelV4["doStream"]>>;
type Part = StreamResult["stream"] extends ReadableStream<infer Value> ? Value : never;

export function modelStream(...chunks: (Part | number)[]): StreamResult {
  let index = 0;
  return {
    stream: new ReadableStream<Part>({
      async pull(controller) {
        if (index === chunks.length) return controller.close();
        let chunk = chunks[index++];
        if (typeof chunk === "number") {
          await Bun.sleep(chunk);
          chunk = chunks[index++];
        }
        if (typeof chunk !== "number" && chunk) controller.enqueue(chunk);
      },
    }),
  };
}

export function finish(unified: "stop" | "tool-calls" = "stop"): Part {
  return {
    type: "finish", finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 7, noCache: 7, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 6, text: 6, reasoning: undefined },
    },
  };
}

export const reply = (text: string) => modelStream(
  { type: "text-start", id: "answer" },
  { type: "text-delta", id: "answer", delta: text },
  { type: "text-end", id: "answer" },
  finish(),
);

export const call = (toolName: string, input: object, toolCallId: string = crypto.randomUUID()): Part =>
  ({ type: "tool-call", toolName, input: JSON.stringify(input), toolCallId });

export { MockLanguageModelV4 };
