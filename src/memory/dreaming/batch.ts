import type { FactLinks } from "./relatedFacts";
import { words } from "../topics";
import type { Topic } from "../topics";
import type { Policy } from "./config";
import type { pendingSources } from "./sources";
import type { Maintenance, Review } from "./types";

type Snapshot = Awaited<ReturnType<Maintenance["inspect"]>>;
type Pending = Awaited<ReturnType<typeof pendingSources>>;

function neighbors(topics: Topic[], p: Policy) {
  const titles = new Map(topics.map(t => [t.id, words(t.title)]));
  const frequency = new Map<string, number>();
  for (const terms of titles.values()) for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const weight = (term: string) => Math.log((titles.size + 1) / frequency.get(term)!) + 1;
  // Distinguishing subjects often start a title. Repeated suffixes carry less signal.
  const sizes = new Map([...titles].map(([id, terms]) => [id, [...terms].reduce((sum, t) => sum + weight(t), 0)]));
  const nearest = new Map<string, string | undefined>();
  return function neighbor(id: string) {
    if (nearest.has(id)) return nearest.get(id);
    const terms = titles.get(id);
    let best: string | undefined, score = 0;
    if (p.merge && terms?.size && p.topicBatch > 1) {
      for (const [other, candidate] of titles) {
        if (id === other || !candidate.size ||
          id.startsWith("topic:communication:") !== other.startsWith("topic:communication:")) continue;
        const order = candidate.values();
        let shared = 0, prefix = true, leading = 0;
        for (const term of terms) {
          prefix = prefix && order.next().value === term;
          if (prefix) leading++;
          if (candidate.has(term)) shared += weight(term);
        }
        const similarity = (leading / Math.min(terms.size, candidate.size) +
          shared / Math.sqrt(sizes.get(id)! * sizes.get(other)!)) / 2;
        if (similarity >= p.neighborThreshold && similarity > score) {
          best = other;
          score = similarity;
        }
      }
    }
    nearest.set(id, best);
    return best;
  };
}

// Give the reviewer explicit comparisons without a separate classification call.
// References only identify pages, never authorize a merge.
export function comparisons(topics: Topic[], p: Policy) {
  if (!p.merge) return [];
  const neighbor = neighbors(topics, p);
  return topics.flatMap(({ id }, i) => {
    const other = neighbor(id);
    if (!other || neighbor(other) !== id) return [];
    const j = topics.findIndex(t => t.id === other);
    return j > i ? [[i + 1, j + 1]] : [];
  });
}

// Keep a pending source's owners together. Pack the nearest title beside each
// seed before admitting more work. Similarity only schedules a comparison.
export function reviewTopics(topics: Topic[], todo: string[], p: Policy, deep: boolean, required: string[] = [],
  links?: FactLinks) {
  const pending = new Set(todo);
  const neighbor = neighbors(deep ? topics.filter(t => pending.has(t.id)) : topics, p);
  const chosen = new Set(required.slice(0, p.topicBatch));
  for (const id of todo) {
    if (chosen.size >= p.topicBatch) break;
    if (chosen.has(id) && !required.includes(id)) continue;
    const best = neighbor(id);
    // A one-sided match must not separate a stronger pair elsewhere in the queue.
    const pair = best && (!deep || neighbor(best) === id);
    const related = links?.filter(link => link.from === id).map(link => link.to) ?? [];
    const companion = pair ? best : related[0];
    if (companion && !chosen.has(companion) && !chosen.has(id) && chosen.size + 2 > p.topicBatch) continue;
    chosen.add(id);
    if (pair && chosen.size < p.topicBatch) chosen.add(best);
    for (const other of related) if (chosen.size < p.topicBatch) chosen.add(other);
  }
  return chosen;
}

function selectTopics(snapshot: Snapshot, p: Policy, todo: string[], seen: string[],
  sources: Review["sources"], deep: boolean, required: string[], links?: FactLinks) {
  const ids = reviewTopics(snapshot.topics, todo, p, deep, required, links);
  const query = words([...snapshot.topics.filter(t => ids.has(t.id)).map(t => t.title + " " + t.scope),
    ...sources.map(s => s.text)].join(" "));
  const pending = new Set(todo);
  const neighbors = snapshot.topics.filter(t => !ids.has(t.id) && !pending.has(t.id) && (!deep || !todo.length)).map(t => ({
    id: t.id, score: [...words(t.title + " " + t.scope)].filter(w => query.has(w)).length,
  })).filter(t => t.score).sort((a, b) => b.score - a.score);
  const selected = new Set([...ids, ...neighbors.map(n => n.id)].slice(0, p.topicBatch));
  const visited = new Set(seen);
  const all = snapshot.facts.filter(f => selected.has(f.topic) && !visited.has(f.id))
    .sort((a, b) => Number(pending.has(b.topic)) - Number(pending.has(a.topic)) || a.time.localeCompare(b.time));
  const facts = all.slice(0, p.factBatch);
  const partial = new Set(all.slice(p.factBatch).map(f => f.topic));
  const remaining = todo.filter(id => !ids.has(id) || partial.has(id));
  return { topics: snapshot.topics.filter(t => selected.has(t.id)), facts, remaining,
    seen: remaining.length ? [...seen, ...facts.filter(f => partial.has(f.topic)).map(f => f.id)] : [] };
}

export function selectBatch(snapshot: Snapshot, policy: Policy, todo: string[], visited: string[], batch: Pending, deep: boolean, links?: FactLinks) {
  const required = batch.owners.get(batch.ids[0]) ?? [];
  const { topics, facts, remaining, seen } = selectTopics(snapshot, policy, todo, visited, batch.sources, deep, required, links);
  // A neighbor can displace another source's page. Leave those rows pending
  // instead of advancing the source cursor past work the model never saw.
  const selected = new Set(topics.map(t => t.id));
  const active = new Set(snapshot.topics.map(t => t.id));
  const reviewed = batch.ids.filter((id, i) => !i || batch.owners.get(id)!.every(t => !active.has(t) || selected.has(t)));
  const visible = new Set(facts.map(f => f.id));
  const incompleteSources = new Set(snapshot.facts.filter(f => !visible.has(f.id)).map(f => f.source));
  for (const source of snapshot.retiredSources ?? []) incompleteSources.add(source);
  const sources = batch.sources.filter(s => reviewed.includes(s.id) && !incompleteSources.has(s.id));
  return { topics, facts, remaining, seen, reviewed, sources, incompleteSources };
}
