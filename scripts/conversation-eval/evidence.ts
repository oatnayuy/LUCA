import { isDeepStrictEqual } from "node:util";
import type { ToolSet } from "ai";
import type { ToolCall } from "../../src/db/schema";
import { taskReference } from "../../src/context/assembler";
import type { Scenario } from "./cases";
import { cancel, dispatch } from "./cases";

export type Execution = ToolCall & { output: unknown };
export type Receipt = { toolCallId?: string | null; toolName?: string | null };
export type Evidence = {
  calls: ToolCall[]; results: string[]; receipts: Receipt[]; executions: Execution[];
  submitted: string[]; cancelled: string[];
};

// Observe the handler independently of the model stream and the orchestrator's message log.
export function observeTools(definitions: ToolSet, executions: Execution[]): ToolSet {
  const observed: ToolSet = {};
  for (const [toolName, definition] of Object.entries(definitions)) {
    const execute = definition.execute;
    observed[toolName] = !execute ? definition : { ...definition, async execute(input, options) {
      const args = structuredClone(input);
      const output = await execute(input, options);
      executions.push({ toolName, toolCallId: options.toolCallId, input: args, output: structuredClone(output) });
      return output;
    } };
  }
  return observed;
}

function blockedBeforeExecution(c: ToolCall, s: Scenario, result: string) {
  const args = c.input as { taskId?: string; replaceTaskId?: string; targetQuote?: string };
  const id = c.toolName === dispatch ? args?.replaceTaskId : c.toolName === cancel ? args?.taskId : undefined;
  if (result !== JSON.stringify({ type: "json", value: { status: "ask_which_task" } })) return false;
  // A target quote without a replacement ID was rejected before it could become a create.
  if (!id) return c.toolName === dispatch && typeof args?.targetQuote === "string" && args.replaceTaskId === undefined;
  if (!s.tasks) return false;
  const allowed = taskReference(s.input, s.tasks.map(t => ({ ...t, resultSummary: t.resultSummary ?? null,
    status: t.resultSummary === undefined ? "running" : "completed" })));
  return !allowed(id, args.targetQuote);
}

export function auditEvidence(t: Evidence, s?: Scenario) {
  const seen = new Set<string>();
  const submitted: string[] = [], cancelled: string[] = [];
  let blocked = 0;
  const paired = t.calls.map(({ toolCallId: id, toolName, input }, i) => {
    if (!id || seen.has(id)) return false;
    seen.add(id);
    const row = t.receipts?.[i];
    const execution = t.executions?.find(e => e.toolCallId === id);
    if (row?.toolCallId !== id || row.toolName !== toolName) return false;
    if (!execution && s && blockedBeforeExecution(t.calls[i], s, t.results[i])) {
      blocked++;
      return true;
    }
    if (execution?.toolName !== toolName || !isDeepStrictEqual(input, execution.input)) return false;
    try {
      const result = JSON.parse(t.results[i]);
      if (result?.type !== "json" || result.value == null ||
          !isDeepStrictEqual(result.value, JSON.parse(JSON.stringify(execution.output)))) return false;
      const value = result.value;
      const args = input as { taskId?: string; replaceTaskId?: string };
      if (toolName === dispatch && value.status === "pending") {
        if (!value.taskId || value.replacedTaskId !== args.replaceTaskId || submitted.includes(value.taskId)) return false;
        submitted.push(value.taskId);
        if (value.replacedTaskId) cancelled.push(value.replacedTaskId);
      }
      if (toolName === cancel && value.status === "cancelled" && args.taskId) cancelled.push(args.taskId);
      return true;
    } catch { return false; }
  });
  const state = isDeepStrictEqual(submitted, t.submitted) && isDeepStrictEqual(cancelled, t.cancelled);
  const complete = t.results.length === t.calls.length && t.receipts?.length === t.calls.length &&
    t.executions?.length === t.calls.length - blocked;
  return { paired, state, blocked, ok: complete && state && paired.every(Boolean) };
}
