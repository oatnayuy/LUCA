import type { PageOptions } from "./hindsight/store";
import { topicBank } from "./hindsight/store";
import { createMemoryService } from "./service";
import type { MemoryOptions } from "./service";
import type { MemoryAdapter } from "./store";

export { memoryKey as hindsightBank } from "./scope";

type Connection = { baseURL: string; apiKey?: string; settleMs?: number; pages?: PageOptions; candidateTokens?: number };

export function createHindsightAdapter({ baseURL, apiKey, settleMs, pages, candidateTokens }: Connection): MemoryAdapter {
  return partition => topicBank(baseURL, apiKey, partition, settleMs, pages, candidateTokens);
}

// Convenience entry point for scripts using the local Hindsight deployment.
export function createHindsightMemory({ baseURL, apiKey, settleMs, pages, candidateTokens, ...options }: Connection & Omit<MemoryOptions, "adapter">) {
  return createMemoryService({ ...options, adapter: createHindsightAdapter({ baseURL, apiKey, settleMs, pages, candidateTokens }) });
}
