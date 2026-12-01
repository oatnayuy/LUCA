import type { ScopeType, Session } from "../db/schema";

export type MemoryMessage = { role: "user" | "assistant"; content: string };
export type MemorySession = Pick<Session, "id" | "userId" | "scopeType">;

export interface MemoryProvider {
  recall(scope: MemorySession, query: string): Promise<string>;
  getSnapshot(userId: string, scopeType: ScopeType): Promise<string>;
  ingestTurnAsync(session: MemorySession, userText: string, assistantText: string): void;
  flush(session: MemorySession, history: MemoryMessage[]): Promise<void>;
}
