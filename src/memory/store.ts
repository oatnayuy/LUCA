import type { Maintenance } from "./dreaming/types";
import type { Topic, Turn } from "./topics";

export type FactWrite = { facet?:string; reviewed?: boolean; source: Pick<Turn, "id" | "sessionId" | "timestamp">; text: string; entities: string[] };
export type TopicWrite = Topic & { facts: FactWrite[] };
export type Evidence = {
  text: string; line: string; topicIds: string[];
  // Provider-supplied mention time of an active source fact, never an inferred event date.
  mentionedAt?: number;
  anchors: string[]; sources: { text: string; line: string }[];
};
export type NoteHit = {
  title: string; snippet: string;
  read(): Promise<{ topicId: string; title: string; body: string } | undefined>;
};
export type TopicEvidence = {
  titles(signal: AbortSignal): Promise<Pick<Topic, "id" | "title">[]>;
  recent(topicIds: string[], signal: AbortSignal): Promise<Evidence[]>;
};

// Bind the partition once. Even lazy note reads stay within the caller's scope.
export type MemoryAdapter = (partition: string) => MemoryStore;
export interface MemoryStore {
  maintenance?: Maintenance;
  evidence?: TopicEvidence;
  saveFacts(facts: FactWrite[]): Promise<void>;
  // Legacy topic tools and replay of persisted plans only.
  catalog(): Promise<{ topics: Topic[]; search(query: string): Promise<string[]> }>;
  save(groups: TopicWrite[]): Promise<void>;
  // Attempts per touched topic. Null while busy, otherwise the IDs submitted
  // for another check. An empty list finishes the current burst.
  reconcile?(attempts: ReadonlyMap<string, number>): Promise<string[] | null>;
  lookup(query: string, mode: "snapshot" | "recall" | "history", signal: AbortSignal, expand?: boolean): Promise<Evidence[]>;
  searchNotes(query: string, topicIds: string[], signal: AbortSignal): Promise<NoteHit[]>;
}
