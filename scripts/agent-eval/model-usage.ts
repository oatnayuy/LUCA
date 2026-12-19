import { appendFileSync } from "node:fs";
import { registerTelemetry, type Telemetry } from "ai";
import type { Usage } from "./runtime";

export type ModelCall = Usage & { suite: string; model: string; reasoning?: number };

// Observe each SDK step once, including background work. Only persist numeric
// usage and model identifiers, never the SDK event (it contains messages).
export function meter(suite: string, record: (call: ModelCall) => void): Telemetry {
  return {
    onStepEnd({ model, response, usage }) {
      // A mock primary can time out and be replaced by a real fallback.
      const id = response.modelId || model.modelId;
      if (model.provider === "mock-provider" && id === model.modelId) return;
      record({ suite, model: id, input: usage.inputTokens, cached: usage.inputTokenDetails.cacheReadTokens,
        output: usage.outputTokens, reasoning: usage.outputTokenDetails.reasoningTokens });
    },
  };
}

export function observeUsage(dir: string, suite: string) {
  registerTelemetry(meter(suite, call => {
    appendFileSync(dir + "/model-usage.jsonl", JSON.stringify(call) + "\n", { mode: 0o600 });
  }));
}
