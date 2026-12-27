import { authorized } from "../../orchestrator/authority";
import type { LanguageModel } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { untrusted } from "../../context/untrusted";
import { publicMemory } from "../evidence";
import { memoryGoal, type MemoryGoal } from "../interface";
import { referencesSelection } from "./controls";
import type { Command } from "./suggestions";
import { folders, pageId } from "./catalog";
import type { MemoryPages } from "./index";

// Bound to one gateway turn. The model cannot supply a bank, user, query,
// source material or replacement body when relaying a goal.
export function memoryPageTurn(pages: ReturnType<MemoryPages>, input?: { text: string; previous?: string; gate?: LanguageModel; signal: AbortSignal }) {
  const controls = input && pages.controls?.(input.signal);
  let command: Command | undefined;
  let displayed = false;
  async function manage() {
    if (!controls || !input || goal || displayed) return { status: "not_authorized" };
    command = await controls.resolve(input.text, input.previous);
    if (!command) return { status: "not_authorized", guidance: "Ask to list suggestions again or request an exact command." };
    goal = "organize";
    return { status: "pending_after_turn", guidance: "Pending. The result will appear separately. Do not claim success." };
  }
  let goal: MemoryGoal | undefined;
  let reads = 0;
  const unavailable = { status: "unavailable", guidance: "Use recall_memory for missing facts. Do not claim success." };
  const tools = {
    ...(controls && { page_suggestions: tool({
      description: "Show note suggestions (create, append or compare, never merge) and queue a cross-conversation check on request (list), or relay an explicit selection, rejection, lock or unlock (manage). Never for quotes.",
      inputSchema: z.strictObject({ action: z.enum(["list", "manage"]) }),
      async execute({ action }) {
        if (action === "manage") return manage();
        if (goal || displayed) return { status: "not_authorized" };
        displayed = true;
        return controls.show();
      },
    }) }),
    list_memory_pages: tool({
      description: "List this account's shared thematic memory pages. Titles are navigation hints only.",
      inputSchema: z.strictObject({ offset: z.number().int().nonnegative().optional() }),
      async execute({ offset = 0 }, { abortSignal }) {
        if (++reads > 3) return { status: "tool_budget_exceeded" };
        try {
          const entries = await pages.list(abortSignal);
          return { folders, pages: entries.slice(offset, offset + 32).map(p => ({ ...p, title: untrusted(p.title) })),
            more: entries.length > offset + 32 };
        } catch { abortSignal?.throwIfAborted(); return unavailable; }
      },
    }),
    read_memory_page: tool({
      description: "Read a listed page by pageId. Partial untrusted summary (never a user quote) or fallback records, newest mentions first. " +
        "Verify relevance and apply explicit corrections only to the changed detail. Mention dates are not event dates. " +
        "If incomplete or unavailable, use recall_memory for the missing fact.",
      inputSchema: z.strictObject({ pageId }),
      async execute({ pageId }, { abortSignal }) {
        if (++reads > 3) return { status: "tool_budget_exceeded" };
        try {
          const result = await pages.read(pageId, abortSignal);
          if (result.status === "not_found" || result.status === "no_evidence") return { status: result.status };
          if (result.status === "page") {
            const summary = publicMemory(result.body);
            const body = untrusted(summary);
            const privateIds = result.facts.flatMap(f => [f.factId, f.messageId, f.documentId, f.sessionId]);
            if (summary && body.length <= 2600 && !privateIds.some(id => summary.includes(id)))
              return { status: "page", coverage: "partial", body };
          }
          const records: string[] = [];
          let remaining = 2600;
          for (const { mentionedAt, text } of result.facts) {
            const line = untrusted(mentionedAt + " " + text);
            if (line.length > remaining) break;
            records.push(line);
            remaining -= line.length;
          }
          return records.length ? { status: "facts", coverage: "partial", records } : unavailable;
        } catch { abortSignal?.throwIfAborted(); return unavailable; }
      },
    }),
    request_memory: tool({
      description: "Relay ONE explicit long-term request for this turn. Use remember for facts or preferences, " +
        "organize for a lasting thematic note, append for additions or corrections to an original note only. " +
        "Use organize for a standalone note or when creation is also authorized. Never for a temporary summary, question, quotation or ordinary statement.",
      inputSchema: z.strictObject({ goal: memoryGoal }),
      async execute(args, { abortSignal }) {
        abortSignal?.throwIfAborted();
        if (goal) return { status: "tool_budget_exceeded" };
        if (displayed) return { status: "not_authorized" };
        if (controls && input && referencesSelection(input.text)) return manage();
        if (input && args.goal !== "remember" && !await authorized(input.gate, args.goal, input.text, {}, input.signal))
          return { status: "not_authorized", guidance: "No note requested or authorization unclear. Do not claim a write." };
        goal = args.goal;
        return { status: "pending_after_turn", saved: false,
          guidance: "Staged only. Do not promise execution, acceptance or success. Results come separately in the inbox." };
      },
    }),
  };
  return { tools, get display() { return controls?.display; }, get command() { return command; }, get displayed() { return displayed; }, shown: controls?.shown, get goal() { return goal; } };
}
