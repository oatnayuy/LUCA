import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";
import type { ScopeType } from "../db/schema";
import { deliverySchema, uniqueExcerpt } from "./completion";
import type { CompletionCriteria } from "./completion";

export type SkillBinding = {
  instructions(): string;
  tools?: ToolSet;
  completion?: CompletionCriteria;
};

export type Skill = {
  name: string;
  description: string;
  usage?: {
    activation: "required" | "optional";
    when: string;
    avoid: string;
    deliverable: string;
  };
  scopes: readonly ScopeType[];
  chat?: SkillBinding;
  worker?: SkillBinding & {
    // Only entry points can be dispatched. Dependencies are explicit and non-transitive.
    entry?: { allow: readonly string[] };
    // Opt-in for fully bound tools with numeric result fields. No model rewrites these values.
    receipt?: { tool: string; labels: Record<string, string>; acceptsNarrative?(text: string): boolean };
  };
};

const counts = z.strictObject({ characters: z.number().int().nonnegative(), lines: z.number().int().positive() });

// Check explicit measurements only. Other numbers can belong to the source or the review.
function matchesCounts(report: string, result?: unknown) {
  // Without a receipt this text is the qualitative part. Measurements belong to the renderer.
  const parsed = result === undefined ? undefined : counts.parse(result);
  const plain = report.replace(/[*_`]/g, "").normalize("NFKC");
  if (/^\d+$/.test(plain)) return Number(plain) === parsed?.characters || Number(plain) === parsed?.lines;
  for (const match of plain.matchAll(/(?<![第\d])(\d+)\s*(characters?\b|chars?\b|lines?\b|个?字符|个?字(?!节)|行(?!业|动|程))/giu)) {
    const expected = /^(lines?|行)$/i.test(match[2]) ? parsed?.lines : parsed?.characters;
    if (Number(match[1]) !== expected) return false;
  }
  for (const match of plain.matchAll(/(characters?|chars?|lines?|字符数|字数|行数)["']?\s*[:=]\s*["']?(\d+)/giu)) {
    const expected = /^(lines?|行数)$/i.test(match[1]) ? parsed?.lines : parsed?.characters;
    if (Number(match[2]) !== expected) return false;
  }
  return true;
}

const metrics: SkillBinding = {
  instructions: () => "Measure only the supplied material. Preserve Unicode code points and whitespace. " +
    "Report only requested measurements directly returned by the tool, using digits. Do not infer breakdowns, recalculate, or add unrequested measurements.",
  completion: { tools: [{
    tool: "count_text", bind: { text: "text" },
    result: counts, acceptsReport: matchesCounts,
  }] },
  tools: {
    count_text: tool({
      description: "Count Unicode code points and lines in literal text.",
      inputSchema: z.strictObject({ text: z.string().min(1).max(6000) }),
      execute: ({ text }) => ({ characters: Array.from(text).length, lines: text.split(/\r\n?|\n/).length }),
    }),
  },
};

// Only application code registers skills. No file paths, instructions or permissions come from the model.
export const catalog: readonly Skill[] = [
  {
    name: "compare_options", description: "Compare multiple alternatives against explicit decision criteria.",
    usage: { activation: "optional", when: "Tradeoffs across several criteria need analysis",
      avoid: "A direct fact or simple calculation suffices", deliverable: "A justified choice or the missing evidence" },
    scopes: ["main", "side"],
    chat: {
      instructions: () => "Use the user's criteria for every option. Mark missing evidence, then explain the tradeoff and recommend an option only when supported.",
    },
  },
  {
    name: "text_metrics", description: "Count exact characters or lines in supplied text.",
    usage: { activation: "required", when: "The user needs an exact measurement",
      avoid: "A length limit alone does not request a measurement", deliverable: "Requested measurements of the exact input" },
    scopes: ["main", "side"], chat: metrics, worker: { ...metrics, entry: { allow: [] },
      receipt: { tool: "count_text", labels: { characters: "字符数", lines: "行数" }, acceptsNarrative: text => matchesCounts(text) } },
  },
  {
    name: "review_text", description: "Review supplied material within the requested scope.",
    usage: { activation: "required", when: "A background review is requested",
      avoid: "The request only asks for a direct response", deliverable: "Findings limited to the requested criteria" },
    scopes: ["main"],
    worker: {
      entry: { allow: ["text_metrics"] },
      instructions: () => "Report only supported findings within the objective. Cite the relevant material. Ground its structure in the source itself. If a requested part is missing, flag it instead of inventing it. Only suggest changes when requested and verify them against the same constraints.",
    },
  },
];

export function workerEntries(scope: ScopeType) {
  return catalog.filter(s => s.scopes.includes(scope) && s.worker?.entry).map(s => s.name).sort();
}

// Persisted jobs from before explicit input selection still use the model-driven tool loop.
export function legacySkillPayload(scope: ScopeType) {
  const allowed = catalog.filter(s => s.scopes.includes(scope) && s.worker);
  return z.strictObject({
    skill: z.enum(workerEntries(scope)),
    objective: z.string().trim().min(1).max(1000),
    text: z.string().min(1).max(6000),
    checks: z.array(z.string()).max(2).optional(),
    targets: z.partialRecord(z.enum(allowed.map(s => s.name)), z.string().min(1).max(6000)).optional(),
    deliverable: deliverySchema.optional(),
  }).refine(({ skill, checks, text, targets }) => {
    const entry = allowed.find(s => s.name === skill)?.worker?.entry;
    const assigned = new Set([skill, ...(checks ?? [])]);
    if (!Object.entries(targets ?? {}).every(([id, value]) =>
      assigned.has(id) && value !== undefined && uniqueExcerpt(text, value))) return false;
    return !checks || (new Set(checks).size === checks.length &&
      checks.every(name => name === skill || (entry?.allow.includes(name) && allowed.some(s => s.name === name))));
  });
}

const checkInput = z.strictObject({
  skill: z.string().min(1),
  range: z.enum(["full", "excerpt"]),
  excerpt: z.string().min(1).max(6000).optional(),
  fields: z.array(z.string()).min(1).optional(),
});
export type SkillCheck = z.infer<typeof checkInput>;

export function skillPayload(scope: ScopeType) {
  const available = catalog.filter(s => s.scopes.includes(scope) && s.worker);
  const worker = (name: string) => available.find(s => s.name === name)?.worker;
  const receipts = available.flatMap(s => s.worker?.receipt
    ? [s.name + " requires fields from " + Object.keys(s.worker.receipt.labels).join("|")] : []);
  const dependencies = available.flatMap(s => {
    const names = s.worker?.entry?.allow.filter(n => worker(n)) ?? [];
    return names.length ? [s.name + " allows " + names.join("|")] : [];
  });
  function validFields(name: string, fields?: string[]) {
    const receipt = worker(name)?.receipt;
    if (!receipt) return fields === undefined;
    return !!fields?.length && new Set(fields).size === fields.length && fields.every(k => Object.hasOwn(receipt.labels, k));
  }
  return z.strictObject({
    skill: z.enum(workerEntries(scope)),
    objective: z.string().trim().min(1).max(1000).describe("Entry work only. Additional checks are delivered separately."),
    text: z.string().min(1).max(6000).describe("Exact input to the entry skill without surrounding instructions or boundary markers."),
    fields: z.array(z.string()).min(1).optional().describe("Omit for all other skills. " + receipts.join(". ")),
    checks: z.array(checkInput).max(2).optional().describe(
      "Only for requested additional work. Each item: {skill, range: full|excerpt, excerpt?: exact unique substring, fields?: requested output keys}. " +
      dependencies.join(". ")),
    deliverable: deliverySchema.optional().describe("Omit unless the user specifies output constraints."),
  }).refine(({ skill, text, fields, checks = [] }) => {
    const entry = worker(skill)?.entry;
    return validFields(skill, fields) && new Set(checks.map(c => c.skill)).size === checks.length &&
      checks.every(c => entry?.allow.includes(c.skill) && worker(c.skill) && validFields(c.skill, c.fields) &&
        (c.range === "full" ? c.excerpt === undefined : !!c.excerpt && uniqueExcerpt(text, c.excerpt)));
  });
}
