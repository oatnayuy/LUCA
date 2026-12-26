import { untilAborted } from "../llm/abort";
import { searchable, tokens, words } from "./topics";
import type { Evidence, MemoryStore, TopicEvidence } from "./store";

// Prefer complete records. Only split a record that could never fit on its own.
function pack(lines: string[], limit: number) {
  let text = "";
  for (const line of new Set(lines)) {
    const room = limit - text.length - Number(!!text);
    if (room <= 0) break;
    if (!line || (line.length > room && line.length <= limit)) continue;
    const part = line.length <= room ? line : line.slice(0, room).replace(/[\uD800-\uDBFF]$/, "");
    text += (text ? "\n" : "") + part;
  }
  return text;
}

// A short observation can omit the very qualifier that separates two
// namesakes. Restore its linked source only with a matching subject AND
// an independent verbatim statement about it, never by a name alone.
function corroborates(text: string, source: string, anchor: string) {
  const subject = searchable(anchor);
  const claim = searchable(text).replaceAll(subject, " ").trim();
  if (claim.replaceAll(" ", "").length < 6) return false;
  return source.replaceAll(subject, " ").includes(" " + claim + " ");
}

function rankedLines(query: string, rows: Evidence[], order: "hybrid" | "provider" = "provider") {
  if (!query) return rows.map(r => r.line);
  const terms = order === "hybrid" ? words(query.normalize("NFKC")) : undefined;
  const input = searchable(query);
  const frequency = new Map<string, number>();
  const candidates = rows.map((row, rank) => {
    // Keep provenance next to its observation. An ambiguous name alone must
    // never pull in the linked details of a different person.
    const anchors = row.anchors.filter(a => a.length >= 2 && input.includes(searchable(a)));
    const sources = row.sources.filter(source => {
      const text = searchable(source.text);
      const matches = anchors.filter(a => text.includes(searchable(a)));
      return matches.some(a => matches.some(b => !a.includes(b) && !b.includes(a)) ||
        corroborates(row.text, text, a));
    });
    const hits = terms ? [...words([row.text, ...sources.map(s => s.text)].join(" ").normalize("NFKC"))]
      .filter(w => terms.has(w)) : [];
    for (const word of hits) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    return { row, rank, sources, hits };
  });
  // Balance the provider's semantic order with discriminating query terms.
  // Repeated references to one subject should not crowd out another subject.
  const ranked = order === "provider" ? candidates : candidates.map(c => ({
    ...c, weight: c.hits.reduce((n, w) => n + 1 / Math.sqrt(frequency.get(w)!), 0) +
      1 / (1 + c.rank / 5) + Number(!!c.sources.length),
  })).sort((a, b) => Number(a.row.line.startsWith("[stale]")) - Number(b.row.line.startsWith("[stale]")) ||
    b.weight - a.weight);
  const covered = new Set<string>(), first: string[] = [], rest: string[] = [];
  const linked = new Set<string>();
  for (const { row, sources, hits } of ranked) {
    const list = order === "hybrid" && hits.some(w => !covered.has(w)) && !row.line.startsWith("[stale]") ? first : rest;
    hits.forEach(w => covered.add(w));
    for (const source of sources) {
      if (linked.size >= 3 || source.line.length > 400 || linked.has(source.line)) continue;
      linked.add(source.line);
      list.push(source.line);
      break;
    }
    list.push(row.line);
  }
  return [...first, ...rest];
}

export function renderEvidence(query: string, rows: Evidence[], order: "hybrid" | "provider" = "provider") {
  return pack(rankedLines(query, rows, order), 2000);
}

// Select by relevance first. Within that window, show dated source facts
// newest first, preserving the positions of observations and undated rows.
// A correction and its prior value can both be valid world records.
function currentEvidence(query: string, rows: Evidence[]) {
  const selected = renderEvidence(query, rows).split("\n");
  const dates = new Map(rows.filter(r => Number.isFinite(r.mentionedAt)).map(r => [r.line, r.mentionedAt!]));
  const timed = selected.filter(line => dates.has(line)).sort((a, b) => dates.get(b)! - dates.get(a)!);
  let i = 0;
  return selected.map(line => dates.has(line) ? timed[i++] : line).join("\n");
}

export async function snapshot(store: MemoryStore, query: string, timeout: number) {
  const signal = AbortSignal.timeout(timeout);
  const rows = await untilAborted(store.lookup(query, "snapshot", signal), signal);
  return currentEvidence("", rows);
}

// Mask covered spans before scoring additional topics. Overlapping character pairs
// at a word boundary should not pull in another note about the same entity.
function remainingTerms(query: string, covered: Set<string>) {
  const text = query.toLowerCase();
  const mask = text.split("");
  for (const term of words(text)) {
    if (!covered.has(term)) continue;
    for (let start = text.indexOf(term); start >= 0; start = text.indexOf(term, start + 1)) {
      mask.fill(" ", start, start + term.length);
    }
  }
  return new Set(mask.join("").split(/\s+/).flatMap(part => [...words(part)]));
}

async function relatedNotes(store: MemoryStore, query: string, ids: string[], signal: AbortSignal) {
  const results = await store.searchNotes(query, ids, signal);
  const terms = words(query);
  const ranked = results.map(hit => {
    const matches = [...words(hit.title + " " + hit.snippet)].filter(w => terms.has(w));
    return { hit, matches };
  }).sort((a, b) => b.matches.length - a.matches.length);
  const first = ranked[0];
  if (!first) return [];
  // Read a second note only when it explains another part of the query.
  const extra = remainingTerms(query, new Set(first.matches));
  // A compound question can use the same predicate for multiple subjects. A tied
  // match on all the best terms is relevant even without a new query substring.
  const second = ranked.slice(1).find(p => p.matches.some(w => extra.has(w))) ??
    ranked.slice(1).find(p => p.matches.length > 0 && p.matches.length === first.matches.length &&
      p.matches.every(w => first.matches.includes(w)));
  const notes = await Promise.all((second ? [first, second] : [first]).map(p => p.hit.read().catch(() => undefined)));
  return notes.flatMap(note => note?.body && ids.includes(note.topicId) ? [note] : []);
}

// Match a named matter across older pages whose titles also describe one attribute.
// A short shared place or a substring of a Latin word is insufficient evidence.
async function namedEvidence(index: TopicEvidence, query: string, ids: string[], signal: AbortSignal) {
  const input = searchable(query.slice(0, 600));
  const matches = (await index.titles(signal)).flatMap(({ id, title }) => {
    if (id.startsWith("topic:communication:")) return [];
    const terms = tokens(title);
    let anchor = " ", length = 0, matched = 0;
    for (const token of terms) {
      if (!input.includes(anchor + token + " ")) break;
      anchor += token + " ";
      length += token.length;
      matched++;
    }
    if (matched < terms.length && matched < 2) return [];
    if (length < 4 && !(length >= 2 && ids.includes(id) && matched === terms.length)) return [];
    return [{ id, anchor, length, suffix: terms.slice(matched).join(" ") }];
  }).sort((a, b) => b.length - a.length || Number(ids.includes(b.id)) - Number(ids.includes(a.id)));
  // Prefer the more specific mention unless another attribute is requested too.
  const selected: typeof matches = [];
  for (const match of matches) {
    if (selected.some(n => n.length > match.length && n.anchor.includes(match.anchor)) &&
      (!match.suffix || !input.includes(" " + match.suffix + " "))) continue;
    selected.push(match);
    if (selected.length === 3) break;
  }
  if (!selected.length) return [];
  const facts = await index.recent(selected.map(m => m.id), signal);
  return facts.filter(f => f.topicIds.length === 1 && selected.some(m =>
    m.id === f.topicIds[0] && searchable(f.text).includes(m.anchor)));
}

// Normal recall consumes evidence only. Even a miss or a mix of old and
// untagged rows must never authorize a legacy directory or root-page read.
export async function recallContext(store: Pick<MemoryStore, "lookup">, query: string, history = false, expand = false) {
  const signal = AbortSignal.timeout(3000);
  const rows = await untilAborted(store.lookup(query, history ? "history" : "recall", signal, expand), signal);
  return history ? renderEvidence(query, rows) : currentEvidence(query, rows);
}

// Explicit compatibility path for the old tagged-page reader. No online caller.
export async function legacyTopicContext(store: MemoryStore, query: string, history = false, expand = false) {
  const signal = AbortSignal.timeout(3000);
  const rows = await untilAborted(store.lookup(query, history ? "history" : "recall", signal, expand), signal);
  const ids = [...new Set(rows.flatMap(row => row.topicIds))].slice(0, 12);
  if (!ids.length && rows.length) return renderEvidence(query, rows);
  const [notes, recent] = await Promise.all([
    ids.length ? untilAborted(relatedNotes(store, query, ids, signal), signal).catch(() => []) : [],
    store.evidence ? untilAborted(namedEvidence(store.evidence, query, ids, signal), signal).catch(() => []) : [],
  ]);
  if (!notes.length && !recent.length) return renderEvidence(query, rows);

  // A tagged note cannot certify coverage of untagged claims. When both
  // formats match, give the full base result first use of the budget.
  if (rows.some(r => !r.topicIds.length)) {
    return pack([...rankedLines(query, rows), ...recent.map(r => r.line),
      ...notes.map(n => pack([n.title + "\n" + n.body], 420))], 2000);
  }

  // Keep new matching facts even if their note is still being built.
  const selected = new Set([...notes.map(note => note.topicId), ...recent.flatMap(r => r.topicIds)]);
  const extra = remainingTerms(query, words(notes.map(n => n.title + " " + n.body).join(" ")));
  for (const row of rows) {
    if ([...words(row.text)].some(term => extra.has(term))) {
      for (const id of row.topicIds) selected.add(id);
    }
  }
  const detail = rankedLines(query, rows.filter(r => !r.topicIds.length || r.topicIds.some(id => selected.has(id))));
  const text = notes.map(n => pack([n.title + "\n" + n.body], 420)).join("\n");
  const latest = pack(recent.map(r => r.line), Math.min(1000, 2000 - text.length - 402));
  const room = 2000 - latest.length - text.length - Number(!!latest) - Number(!!text);
  return [latest, pack(detail, room), text].filter(Boolean).join("\n");
}
