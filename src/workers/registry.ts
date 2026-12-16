import type { ModelV4 } from "../llm/provider";
import type { TraceParent } from "../llm/telemetry";
import { createLlmWorkerHandler } from "./llmWorker";
import { z } from "zod";
import type { ScopeType, TaskPayload } from "../db/schema";
import { legacySkillPayload, skillPayload } from "../skills/catalog";
import { createSkills } from "../skills/runtime";

export type WorkerAttempt = {
  step: number; tool: string;
  status: "returned" | "material_mismatch" | "invalid_tool_result" | "tool_failed" | "tool_budget_exceeded";
};

export interface TaskContext {
  taskId: string;
  model?: ModelV4;
  trace?: TraceParent;
  signal: AbortSignal;
  maxSteps: number;
  onEvidence?(tool: string): void;
  onToolAttempt?(attempt: WorkerAttempt): void;
  step<T>(run: (payload: TaskPayload, signal: AbortSignal, scope?: ScopeType) => Promise<T>): Promise<T>;
}

export type TaskRegistry = ReadonlyMap<string, Handler>;

type Handler = {
  payload: z.ZodType | ((scope: ScopeType) => z.ZodType);
  evaluation?: "isolated";
  run(context: TaskContext): Promise<string>;
};

export function taskSchema(handler: Handler, scope: ScopeType) {
  return typeof handler.payload === "function" ? handler.payload(scope) : handler.payload;
}

export function validateTask(taskType: string, payload: TaskPayload, scope: ScopeType, handlers = registry) {
  const handler = handlers.get(taskType);
  return !!handler && taskSchema(handler, scope).safeParse(payload).success;
}

// Give the model the same field names, limits and scope-specific choices that the server validates.
export function taskPayloadHints(types: readonly string[], scope: ScopeType, handlers = registry) {
  function describe(schema: z.core.JSONSchema.JSONSchema): string {
    const fields = Object.entries(schema.properties ?? {}).map(([field, rule]) => {
      if (typeof rule === "boolean") return field;
      const min = rule.minLength ?? rule.minimum ?? rule.minItems, max = rule.maxLength ?? rule.maximum ?? rule.maxItems;
      const limits = min !== undefined || max !== undefined ? "(" + (min ?? "") + ".." + (max ?? "") + ")" : "";
      const kind = rule.properties ? describe(rule) : rule.enum?.join("|") ?? rule.type;
      const usage = rule.description ? " [" + rule.description + "]" : "";
      return field + (schema.required?.includes(field) ? ": " : "?: ") + kind + limits + usage;
    });
    return "{" + fields.join(", ") + "}";
  }
  return [...types].sort().map(name => {
    const handler = handlers.get(name);
    if (!handler) return name;
    return name + " " + describe(z.toJSONSchema(taskSchema(handler, scope)));
  }).join("\n");
}

export const registry: TaskRegistry = new Map<string, Handler>([
  ["run_skill", {
    payload: skillPayload,
    evaluation: "isolated",
    async run(ctx) {
      if (!ctx.model) throw new Error("Worker model is not configured");
      return createLlmWorkerHandler({
        model: ctx.model, tools: {},
        skillInstructions: "Complete the delegated objective using the active entry skill. You have only the supplied text.",
        skills(payload, scope) {
          if (!scope) throw new Error("Missing task source");
          const parsed = skillPayload(scope).safeParse(payload);
          if (parsed.success) {
            const { skill, checks = [], fields, deliverable } = parsed.data;
            return createSkills(scope, {
              role: "worker", entry: skill, checks: checks.map(c => c.skill), deliverable,
              targets: Object.fromEntries(checks.map(c => [c.skill, c.excerpt])),
              fields: Object.fromEntries([{ skill, fields }, ...checks].flatMap(c => c.fields ? [[c.skill, c.fields]] : [])),
            });
          }
          const { skill, checks, deliverable, targets } = legacySkillPayload(scope).parse(payload);
          // Repeating the entry in checks does not grant another skill or require a second load.
          return createSkills(scope, { role: "worker", entry: skill, checks: checks?.filter(name => name !== skill), deliverable, targets });
        },
      }).run(ctx);
    },
  }],
]);
