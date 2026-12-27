import { z } from "zod";

export const memoryGoal = z.enum(["remember", "organize", "append"]);
export type MemoryGoal = z.infer<typeof memoryGoal>;
import type { ScopeType, Session } from "../db/schema";

export type MemorySession = Pick<Session, "id" | "userId" | "scopeType">;

export interface MemoryProvider {
  review?: ReturnType<typeof import("./review/runtime").reviewRuntime>;
  forget?(owner: MemorySession, id: string, text: string, signal: AbortSignal, check: () => Promise<void>): Promise<unknown>;
  recall(scope: MemorySession, query: string, history?: boolean, expand?: boolean, throwOnError?: boolean): Promise<string>;
  // Optional for providers without shared, versioned writes.
  getRevision?(scope: MemorySession): Promise<string>;
  // Writers must distinguish a successful empty read from an unavailable store.
  getSnapshot(userId: string, scopeType: ScopeType, options?: { throwOnError: boolean }): Promise<string>;
  ingestTurnAsync(session: MemorySession, userText: string, assistantText: string,
    source?: { messageId: string; explicit: boolean; previous?: string; observation?: import("./review/signals").Event; timestamp?: string; priorReply?: string; goal?: MemoryGoal; control?: boolean; noPage?: boolean }): void;
  flush(session: MemorySession): Promise<void>;
}
