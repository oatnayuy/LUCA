import { words } from "../topics";
import type { Policy } from "./config";
import type { Fact, FactLink, Maintenance } from "./types";

export type FactLinks = readonly FactLink[];
type Snapshot = Awaited<ReturnType<Maintenance["inspect"]>>;

// Evidence can point to an older page even if neither title names the other.
// Only return page IDs. An edge here never authorizes a merge or a write.
export async function relatedFacts(snapshot: Snapshot, policy: Policy, todo: string[], pending: string[],
  seen: string[], deep: boolean, search?: Maintenance["searchFacts"]): Promise<FactLinks> {
  const { factNeighbors: limit, topicBatch } = policy;
  const links: FactLink[] = [];
  if (!limit || !policy.merge || topicBatch < 2 || !todo.length) return links;
  const active = new Set(snapshot.topics.map(t => t.id));
  const allowed = deep ? new Set(todo.filter(id => active.has(id))) : active;
  // Even when all the pages fit together, links flag individual facts for review.
  if (allowed.size < 2) return links;
  const visited = new Set(seen), changed = new Set(pending);
  const facts = snapshot.facts.filter(f => allowed.has(f.topic) && !visited.has(f.id) && f.text.trim());
  const byId = new Map(facts.map(f => [f.id, f]));
  const sameSection = (a: string, b: string) =>
    a.startsWith("topic:communication:") === b.startsWith("topic:communication:");
  const seeds = new Set(todo.filter(t => allowed.has(t)).slice(0, topicBatch));
  const queries = facts.filter(f => seeds.has(f.topic) && (deep || changed.has(f.source)));

  // Count independent facts supporting a term per page. The query itself must
  // not count as support for keeping an erroneously assigned fact in place.
  const index = new Map<string, Map<string, number>>();
  for (const f of facts) for (const term of words(f.text)) {
    const pages = index.get(term) ?? new Map<string, number>();
    pages.set(f.topic, (pages.get(f.topic) ?? 0) + 1);
    index.set(term, pages);
  }
  const votes = new Map<string, Map<string, { score: number; fact: string }>>();
  function vote({topic: from, id}: Fact, to: string, weight: number) {
    if (from === to || !sameSection(from, to)) return;
    const row = votes.get(from) ?? new Map<string, { score: number; fact: string }>();
    row.set(to, { score: (row.get(to)?.score ?? 0) + weight, fact: id });
    votes.set(from, row);
  }
  const probes: { fact: Fact; support: number }[] = [];
  for (const fact of queries) {
    const scores = new Map<string, number>();
    for (const term of words(fact.text)) {
      const pages = index.get(term)!;
      // Ignore boilerplate shared by many independent matters.
      if (pages.size > Math.max(2, allowed.size / 10)) continue;
      for (const [id, count] of pages) {
        if ((id === fact.topic && count === 1) || !sameSection(fact.topic, id)) continue;
        scores.set(id, (scores.get(id) ?? 0) + 1 / pages.size);
      }
    }
    const own = scores.get(fact.topic) ?? 0;
    scores.delete(fact.topic);
    const [best] = [...scores].sort((a,b) => b[1] - a[1]);
    if (best && best[1] >= 1 && best[1] > own) vote(fact, best[0], 1);
    else if (own < 1) probes.push({ fact, support: own });
  }

  // Spend the bounded native search budget on facts without a lexical anchor.
  if (search && policy.factQueryLimit && probes.length) {
    const used = new Set<string>();
    const selected = probes.sort((a,b) => a.support - b.support || b.fact.time.localeCompare(a.fact.time))
      .filter(({fact}) => !used.has(fact.topic) && used.add(fact.topic)).slice(0, policy.factQueryLimit);
    const hits = await Promise.all(selected.map(async ({fact}) => {
      const results = await search(fact.text.slice(0, 600), policy.factTimeoutMs).catch(() => []);
      return results.flatMap(({id, similarity}) => {
        const target = byId.get(id);
        return target && target.topic !== fact.topic && target.source !== fact.source &&
          sameSection(target.topic, fact.topic) && similarity >= policy.factSimilarity
          ? [{ fact, to: target.topic, similarity }] : [];
      }).sort((a,b) => b.similarity - a.similarity)[0];
    }));
    for (const hit of hits) if (hit) vote(hit.fact, hit.to, hit.similarity);
  }
  for (const [from, row] of votes) {
    const ranked = [...row].sort((a, b) => b[1].score - a[1].score);
    for (const [to, evidence] of ranked.slice(0, limit)) links.push({ from, to, fact: evidence.fact });
  }
  return links;
}
