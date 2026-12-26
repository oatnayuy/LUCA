import { deniedDocuments } from "./barrier";
import type { Database } from "../db";
import type { PageOptions } from "./hindsight/store";
import { topicBank } from "./hindsight/store";
import { createMemoryService } from "./service";
import type { MemoryOptions } from "./service";
import type { MemoryAdapter } from "./store";

export { memoryKey as hindsightBank } from "./scope";

type Connection = { db?: Database; baseURL: string; apiKey?: string; settleMs?: number; pages?: PageOptions; candidateTokens?: number };

export function createHindsightAdapter({ db, baseURL, apiKey, settleMs, pages, candidateTokens }: Connection): MemoryAdapter {
  return partition => topicBank(baseURL, apiKey, partition, settleMs, pages, candidateTokens, db && (() => deniedDocuments(db, partition)));
}

// Convenience entry point for scripts using the local Hindsight deployment.
export function createHindsightMemory({ db, baseURL, apiKey, settleMs, pages, candidateTokens, ...options }: Connection & Omit<MemoryOptions, "adapter">) {
  return createMemoryService({ ...options, adapter: createHindsightAdapter({ db: db ?? options.organizer?.db, baseURL, apiKey, settleMs, pages, candidateTokens }) });
}
