import { z } from "zod";
import type { Evidence } from "../store";
import { renderEvidence } from "../recall";
import { publicMemory } from "../evidence";

export const topicTag = /^topic:(?:communication:)?[a-f0-9-]{36}$/;

const fact = z.object({
  text: z.string().transform(publicMemory), mentioned_at: z.string().nullish(), type: z.string().nullish(),
  tags: z.array(z.string()).nullish(), entities: z.array(z.string()).nullish(), source_fact_ids: z.array(z.string()).nullish(),
});
const response = z.object({
  results: z.array(fact),
  source_facts: z.record(z.string(), fact).nullish(),
});

export const recallOptions = {
  budget: "mid", max_tokens: 4096, prefer_observations: true,
  include: { source_facts: { max_tokens: 2400, max_tokens_per_observation: 300 } },
} as const;

function line(row: z.infer<typeof fact>) {
  return [row.tags?.some(t => t.startsWith("past:")) ? "[historical]" : row.tags?.some(t => t.startsWith("weak:")) ? "[stale]" : "", row.mentioned_at, row.type, row.text.replace(/\s+/g, " ")].filter(Boolean).join(" ");
}

// Only follow links attached to an observation returned by the scoped request.
export function decodeEvidence(data: unknown, history = false): Evidence[] {
  const { results, source_facts } = response.parse(data);
  const visible = (row: z.infer<typeof fact>) => !row.tags?.some(tag =>
    /^(withdrawn|duplicate|hypothesis):/.test(tag) || (!history && /^past:/.test(tag)));
  const ranked = results.filter(row => row.text && visible(row) && !row.source_fact_ids?.some(id => source_facts?.[id] && !visible(source_facts[id])));
  const priority = (row: z.infer<typeof fact>) => row.tags?.some(t => t.startsWith("weak:")) ? 1 : 0;
  return ranked.sort((a, b) => priority(a) - priority(b)).map(row => ({
    text: row.text, line: line(row), topicIds: row.tags?.filter(tag => topicTag.test(tag)) ?? [],
    ...(row.type === "world" && !priority(row) && row.mentioned_at && { mentionedAt: Date.parse(row.mentioned_at) }),
    anchors: row.entities ?? [],
    sources: row.type === "observation" ? (row.source_fact_ids ?? []).flatMap(id => {
      const source = source_facts?.[id];
      return source?.text ? [{ text: source.text, line: line(source) }] : [];
    }) : [],
  }));
}

export function renderRecall(query: string, data: unknown) {
  return renderEvidence(query, decodeEvidence(data));
}
