import type { ToolSet } from "ai";

export const chatLimits = { steps: 7, calls: 8, outputTokens: 4096 };
export const workerLimits = { steps: 8, calls: 12, outputTokens: 6144 };

type Limits = typeof chatLimits;

// Count actual executions too: one model step can request a batch of tools.
export function runBudget(limits: Limits) {
  let calls = 0, tokens = 0, repeated = false;
  const seen = new Map<string, number>();
  function guard(tools: ToolSet): ToolSet {
    const guarded: ToolSet = {};
    for (const [name, definition] of Object.entries(tools)) {
      const execute = definition.execute;
      if (!execute) {
        guarded[name] = definition;
        continue;
      }
      guarded[name] = {
        ...definition,
        execute(input, options) {
          options.abortSignal?.throwIfAborted();
          const key = name + ":" + JSON.stringify(input, (_, value) => {
            if (!value || typeof value !== "object" || Array.isArray(value)) return value;
            return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
          });
          const count = seen.get(key) ?? 0;
          const mutation = name === "request_memory" || name === "remember_memory" || name === "dispatch_async_task" || name === "cancel_async_task";
          if (calls >= limits.calls || count >= (mutation ? 1 : 2)) return { status: "tool_budget_exceeded" };
          seen.set(key, count + 1);
          calls++;
          if (count > 0 && name !== "load_skill") repeated = true;
          return execute(input, options);
        },
      };
    }
    return guarded;
  }
  return {
    guard,
    record(outputTokens?: number) { tokens += outputTokens ?? 0; },
    finish(stepIndex: number) {
      return stepIndex >= limits.steps - 1 || calls >= limits.calls || repeated || tokens >= limits.outputTokens;
    },
  };
}
