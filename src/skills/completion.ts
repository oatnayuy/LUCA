import { isDeepStrictEqual } from "node:util";
import type { ToolSet } from "ai";
import { z } from "zod";
import type { TaskPayload } from "../db/schema";

// Only trusted registrations define evidence. A request may add delivery constraints, never remove them.
export type ToolRequirement = {
  tool: string;
  selectedText?: string;
  // Map tool argument names to fields of the original, validated task.
  bind?: Readonly<Record<string, string>>;
  result: z.ZodType;
  // Optional, local validation of the actual report against the validated receipt.
  acceptsReport?: (text: string, result: unknown) => boolean;
};

export const deliverySchema = z.strictObject({
  format: z.enum(["text", "json"]).optional(),
  maxChars: z.number().int().positive().max(500).optional(),
  requiredFields: z.array(z.string().trim().min(1).max(64)).max(20).optional().describe("Only with format=json."),
}).refine(v => !v.requiredFields?.length || v.format === "json");

export type Delivery = z.infer<typeof deliverySchema>;
export type CompletionCriteria = {
  tools?: readonly ToolRequirement[];
  // Validate the final string, or the parsed value for a JSON deliverable.
  output?: z.ZodType;
};

export function uniqueExcerpt(text: unknown, excerpt: string) {
  if (typeof text !== "string" || !excerpt.length || !excerpt.isWellFormed()) return false;
  const start = text.indexOf(excerpt);
  return start >= 0 && start === text.lastIndexOf(excerpt);
}

export function assignedMaterial(payload: TaskPayload, excerpt?: string): TaskPayload {
  if (excerpt === undefined) return payload;
  if (!uniqueExcerpt(payload.text, excerpt)) throw new Error("Invalid material selection");
  return { ...payload, text: excerpt };
}

export function matchesMaterial(input: unknown, payload: TaskPayload, bind: ToolRequirement["bind"]) {
  const fields = Object.entries(bind ?? {});
  return fields.length > 0 && !!input && typeof input === "object" && fields.every(([arg, key]) =>
    Object.hasOwn(input, arg) && Object.hasOwn(payload, key) && isDeepStrictEqual((input as TaskPayload)[arg], payload[key]));
}

export class IncompleteTaskError extends Error {
  constructor() { super("Worker completion criteria not met"); }
}

export class EvidenceError extends Error {
  constructor(readonly code: "material_mismatch" | "invalid_tool_result") {
    super(code === "material_mismatch"
      ? "Tool arguments do not match the assigned material. Copy the assigned fields verbatim, including whitespace. For text use the skill's target if set, otherwise the full text."
      : "Invalid tool result. Retry within budget. Do not invent a result.");
  }
}

export function evidenceFor(requirements: readonly ToolRequirement[], tools: ToolSet, payload: TaskPayload,
  onEvidence?: (tool: string) => void) {
  const pending = new Map(requirements.map(rule => [rule.tool, rule]));
  const receipts = new Map<string, unknown>();
  const validators = new Map<string, (text: string) => boolean>();
  if (pending.size !== requirements.length) throw new Error("Duplicate tool requirement");
  const guarded: ToolSet = { ...tools };
  for (const rule of requirements) {
    const definition = tools[rule.tool];
    const execute = definition?.execute;
    if (!execute) throw new Error("Required tool is unavailable");
    const bindings = Object.entries(rule.bind ?? {});
    const material = assignedMaterial(payload, rule.selectedText);
    if (bindings.some(([, key]) => !Object.hasOwn(payload, key))) throw new Error("Missing evidence source");
    guarded[rule.tool] = {
      ...definition,
      async execute(input, options) {
        options.abortSignal?.throwIfAborted();
        if (bindings.length && !matchesMaterial(input, material, rule.bind)) {
          throw new EvidenceError("material_mismatch");
        }
        const result = await execute(input, options);
        options.abortSignal?.throwIfAborted();
        const parsed = rule.result.safeParse(result);
        if (!parsed.success) throw new EvidenceError("invalid_tool_result");
        receipts.set(rule.tool, parsed.data);
        const check = rule.acceptsReport;
        if (check) validators.set(rule.tool, text => check(text, parsed.data));
        if (pending.delete(rule.tool)) onEvidence?.(rule.tool);
        return result;
      },
    };
  }
  return { tools: guarded, receipts, missing: () => [...pending.keys()],
    accepts: (text: string) => [...validators.values()].every(check => check(text)) };
}

// A receipt is appended last and never passes through text generation or truncation.
export function withReceipts(summary: string, parts: { fields: string[]; labels: Record<string, string>; tool: string }[],
  receipts: ReadonlyMap<string, unknown>, delivery?: Delivery) {
  if (!parts.length) return summary;
  const json = delivery?.format === "json";
  let values: Record<string, unknown> = {};
  if (json && summary) {
    try { values = JSON.parse(summary); } catch { return undefined; }
    if (!values || typeof values !== "object" || Array.isArray(values)) return undefined;
  }
  const lines = [];
  for (const { fields, labels, tool } of parts) {
    const result = receipts.get(tool);
    for (const key of fields) {
      if (!result || typeof result !== "object" || !Object.hasOwn(result, key) || Object.hasOwn(values, key)) return undefined;
      const value = (result as Record<string, unknown>)[key];
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      values[key] = value;
      lines.push(labels[key] + "：" + value);
    }
  }
  return json ? JSON.stringify(values) : [summary.trim(), ...lines].filter(Boolean).join("\n");
}

// A structured or explicitly bounded deliverable must be valid as returned. Never truncate JSON.
export function checkDelivery(text: string, limit: number, delivery?: Delivery, schemas: readonly z.ZodType[] = []) {
  let value = text.trim();
  if (!value || value.includes("\0")) return undefined;
  const bound = Math.min(delivery?.maxChars ?? limit, limit);
  const chars = Array.from(value);
  if (chars.length > bound) {
    if (delivery?.maxChars || delivery?.format === "json" || schemas.length) return undefined;
    value = chars.slice(0, bound).join("");
    const end = value.search(/[。！？.!?](?=[^。！？.!?]*$)/);
    if (end >= 0) value = value.slice(0, end + 1);
  }
  let parsed: unknown = value;
  if (delivery?.format === "json") {
    try { parsed = JSON.parse(value); } catch { return undefined; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const object = parsed as Record<string, unknown>;
    if (delivery.requiredFields?.some(k => !Object.hasOwn(object, k) || object[k] == null ||
      (typeof object[k] === "string" && !object[k].trim()))) return undefined;
  }
  if (schemas.some(schema => !schema.safeParse(parsed).success)) return undefined;
  return value;
}
