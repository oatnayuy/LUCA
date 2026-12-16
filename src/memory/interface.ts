import type { ScopeType, Session } from "../db/schema";

export type MemorySession = Pick<Session, "id" | "userId" | "scopeType">;

export interface MemoryProvider {
  recall(scope: MemorySession, query: string, history?: boolean, expand?: boolean): Promise<string>;
  // Writers must distinguish a successful empty read from an unavailable store.
  getSnapshot(userId: string, scopeType: ScopeType, options?: { throwOnError: boolean }): Promise<string>;
  ingestTurnAsync(session: MemorySession, userText: string, assistantText: string,
    source?: { messageId: string; explicit: boolean; priorReply?: string }): void;
  flush(session: MemorySession): Promise<void>;
}
