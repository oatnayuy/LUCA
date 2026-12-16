import { z } from "zod";
import { topicTag } from "./evidence";
import { publicMemory } from "../evidence";
import type { Evidence } from "../store";

const factList = z.object({
  total: z.number(), items: z.array(z.object({
    tags: z.array(z.string()), text: z.string(), state: z.string(),
    fact_type: z.string(), mentioned_at: z.string().nullish(),
  })),
});

// Read recent original claims, including ones written since the last page refresh.
// Use a strict tag filter and recheck every row. Retired and inferred facts have
// different tags and must never be reintroduced through this path.
export async function recentEvidence(ids: string[], read: (path: string) => Promise<unknown>): Promise<Evidence[]> {
  const tags = [...new Set(ids.filter(id => topicTag.test(id)))].slice(0, 3);
  if (!tags.length) return [];
  const params = new URLSearchParams({ type: "world", state: "valid", limit: "32", tags_match: "any_strict" });
  for (const tag of tags) params.append("tags", tag);
  const { items } = factList.parse(await read("/memories/list?" + params));
  const ordinal = (s: string) => Number(s.match(/^〔序(\d+)〕/)?.[1] ?? 0);
  return items.filter(f => f.state === "valid" && f.fact_type === "world" &&
    f.tags.length === 1 && tags.includes(f.tags[0]) && f.text.trim())
    .sort((a, b) => (b.mentioned_at ?? "").localeCompare(a.mentioned_at ?? "") || ordinal(b.text) - ordinal(a.text))
    .map(f => {
      const text = publicMemory(f.text);
      return { text, line: [f.mentioned_at, "world", text].filter(Boolean).join(" "), topicIds: f.tags, anchors: [], sources: [] };
    });
}

// Fetch only the already authorized topic, and only use complete, single-tag evidence.
// No observation prose, timestamps or partial matches are promoted to source material.
export async function compactEvidence(topic: string, maxChars: number,
  read: (path: string) => Promise<unknown>) {
  if (!topicTag.test(topic) || !maxChars) return;
  const params = new URLSearchParams({ type: "world", state: "valid", limit: "32", tags: topic, tags_match: "all_strict" });
  const { total, items } = factList.parse(await read("/memories/list?" + params));
  if (!total || total !== items.length || items.some(f => f.tags.length !== 1 || f.tags[0] !== topic ||
    f.state !== "valid" || f.fact_type !== "world" || !f.text.trim())) return;
  const ordered = items.sort((a, b) => (a.mentioned_at ?? "").localeCompare(b.mentioned_at ?? ""));
  const facts = [...new Set(ordered.map(f => f.text.trim()))];
  if (facts.join("\n").length <= maxChars) return facts;
}

// Exact comparisons modulo Markdown emphasis, bullet markers and whitespace. Numbers,
// negation, punctuation inside identifiers and multiplicity of independent claims matter.
export function sameEvidence(body: string, facts: string[]) {
  const normalize = (s: string) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").replaceAll("**", "").replace(/\s+/g, "");
  const lines = body.split("\n").filter(s => s.trim() && !/^#{1,6}\s/.test(s)).map(normalize).sort();
  const expected = facts.map(normalize).sort();
  return !!expected.length && expected.length === lines.length && expected.every((text, i) => text === lines[i]);
}
