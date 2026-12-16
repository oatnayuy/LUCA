import type { Topic } from "../topics";
import type { Policy } from "./config";

export type Source = { id: string; timestamp: string; sessionId: string; text: string; unassigned?: boolean };
export type Fact = { id: string; document: string; topic: string; text: string; time: string; source: string };
export type FactLink = { from: string; to: string; fact: string };
export type Review = { factLinks?: FactLink[]; excluded?: string[]; incompleteSources?: Set<string>; topics: (Topic & { body?: string })[]; facts: Fact[]; sources: Source[]; now: Date };
export type Change =
  | { kind: "move"; document: string; from: string; to: string }
  | { kind: "add"; document: string; topic: string; text: string; source: Omit<Source, "text"> }
  | { kind: "page"; from?: Topic; to: Topic }
  | { kind: "archive"; topic: string; archived: boolean };

// All IDs are resolved inside a partition. The planner never gets storage credentials or writable tools.
export interface Maintenance {
  inspect(): Promise<{ topics: Topic[]; facts: Fact[]; excluded?: string[]; retiredSources?: string[]; staleTopics?: string[] }>;
  searchFacts?(query: string, timeout: number): Promise<{ id: string; similarity: number }[]>;
  body(topic: string): Promise<string>;
  apply(edit: Change): Promise<void>;
  refresh(ids: string[], policy: Policy, guard: () => Promise<void>): Promise<number | void>;
  settle(): Promise<void>;
}

export function inverse(c: Change): Change {
  switch (c.kind) {
    case "move": return { ...c, from: c.to, to: c.from };
    case "archive": return { ...c, archived: !c.archived };
    case "page": return c.from ? { kind: "page", from: c.to, to: c.from }
      : { kind: "archive", topic: c.to.id, archived: true };
    case "add": return { kind: "move", document: c.document, from: c.topic, to: "withdrawn:" + c.topic };
  }
}
