import { z } from "zod";
import { isNoEvidence } from "../../src/memory/evidence";
import { recall } from "../conversation-eval/cases";

// Later prompts can already contain this turn's results. Only take history
// from the first inference and keep its role boundaries intact.
const messages = z.array(z.object({
  role: z.enum(["system", "user", "assistant", "tool"]), content: z.union([z.string(), z.array(z.unknown())]),
}));
export function visibleHistory(prompts: string[]) {
  const first = messages.parse(JSON.parse(prompts[0]));
  if (first.at(-1)?.role !== "user") throw new Error("Missing initial user request");
  return first.slice(0, -1).filter(m => m.role !== "system");
}

export function hasPriorReceipt(prompts: string[], expected: RegExp) {
  return visibleHistory(prompts).some(m => m.role === "tool" && Array.isArray(m.content) &&
    m.content.some(part => !!part && typeof part === "object" &&
      "toolName" in part && part.toolName === recall && "output" in part &&
      expected.test(JSON.stringify(part.output))));
}

type Trace = {
  requests: { toolName: string; toolCallId: string }[];
  outputs: { id: string | null; name: string | null; content: string | null }[];
  expectedBank: string;
  memory: { type: string; bank?: string }[];
};

export type Lookup = "required" | "forbidden" | "optional";

export function lookupCheck(turn: Trace, policy: Lookup) {
  const calls = turn.requests.filter(c => c.toolName === recall);
  const outputs = turn.outputs.filter(o => o.name === recall);
  const lookups = turn.memory.filter(m => m.type === "recall");
  const reads = lookups.length;
  const scoped = lookups.every(m => !!m.bank && m.bank === turn.expectedBank);
  const decision = policy === "optional" || (policy === "required" ? calls.length > 0 : !calls.length);
  const paired = scoped && calls.length === reads && outputs.length === reads &&
    new Set(calls.map(c => c.toolCallId)).size === calls.length && calls.every(c => {
      const matched = outputs.filter(o => o.id === c.toolCallId);
      if (!c.toolCallId || matched.length !== 1 || !matched[0].content) return false;
      try {
        const result = JSON.parse(matched[0].content);
        return result.type === "json" && (isNoEvidence(result.value) ||
          (typeof result.value === "string" && !!result.value.trim()));
      } catch { return false; }
    });
  return { policy, reads, decision, paired, scoped };
}
