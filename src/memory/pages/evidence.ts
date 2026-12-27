import { z } from "zod";
import { publicMemory } from "../evidence";
import { ref, type Page, type Request } from "./catalog";

const link = z.object({ id: z.uuid(), type: z.literal("world"), text: z.string().min(1) });
const current = link.extend({
  document_id: z.string().min(1), tags: z.array(z.string()).nullish(),
  mentioned_at: z.iso.datetime({ offset: true }),
  metadata: z.object({ facet:z.string().optional(), session_id: z.string().min(1), message_id: z.string().min(1) }),
}).refine(row => !row.tags?.some(t => /^(?:past|withdrawn|duplicate|hypothesis|weak|archive):/.test(t)));
const source = current.and(z.object({ state: z.literal("valid"), tags: z.array(z.string()) }));
const model = z.object({
  id: z.string(), bank_id: z.string(), name: z.string(), content: z.string(), is_page: z.literal(true),
  is_stale: z.boolean(), last_memory_seen_at: z.iso.datetime({ offset: true }).nullish(),
  last_refresh_failed_at: z.null(), tags: z.array(z.string()).length(0),
  last_refreshed_at: z.string().min(1).nullish(),
  reflect_response: z.object({ based_on: z.object({ world: z.array(link).min(1).max(32) }) }),
});

export async function citations(request: Request, bank: string, page: Page) {
  if (page.failed) return;
  const data = model.parse(await request("GET", "/mental-models/" + page.modelId + "?detail=full", undefined, 750));
  const text = data.content.trim();
  if (!text || data.id !== page.modelId || data.bank_id !== bank || data.name !== page.title) return;
  if (data.is_stale !== page.stale) return;
  return { text, seen: data.last_memory_seen_at, refreshed: data.last_refreshed_at, links: data.reflect_response.based_on.world };
}

async function lookup(request: Request, query: string) {
  const raw = await request("POST", "/memories/recall", {
    query, types: ["world"], budget: "mid", max_tokens: 4096, prefer_observations: false,
  });
  const { results } = z.object({ results: z.array(z.unknown()) }).parse(raw);
  return results.flatMap(value => {
    // Recall can omit tags. The subsequent authoritative read must supply them.
    const row = current.safeParse(value);
    return row.success ? [row.data] : [];
  }).slice(0, 64);
}

export const reviewKey = (prefix: string, bank: string, id: string) =>
  prefix + ":topics:" + bank + ":review:" + id;

// Bind a successful semantic review to one native generation and its complete,
// revalidated evidence. Neither citation IDs nor literal wording prove accuracy.
export function fingerprint(bank: string, page: Page, note: NonNullable<Awaited<ReturnType<typeof coverage>>>) {
  return hash([bank, ref(page), page.modelId, note.seen, note.refreshed, note.text, note.facts]);
}

export async function validate(request: Request, hits: Awaited<ReturnType<typeof lookup>>, ids: string[]) {
  const { items, missing } = z.object({ items: z.record(z.string(), z.unknown()), missing: z.array(z.string()) })
    .parse(await request("POST", "/memories/get", { ids }));
  const verified = new Map<string, z.infer<typeof source>>();
  for (const id of ids) {
    const row = source.safeParse(items[id]);
    if (row.success && row.data.id === id && !missing.includes(id) && publicMemory(row.data.text)) verified.set(id, row.data);
  }
  const live = hits.filter(hit => {
    const row = verified.get(hit.id);
    return row && row.text === hit.text && row.document_id === hit.document_id &&
      row.metadata.session_id === hit.metadata.session_id && row.metadata.message_id === hit.metadata.message_id;
  });
  return { verified, live };
}

export async function sources(request: Request, query: string): Promise<z.infer<typeof current>[]> {
  const hits = await lookup(request, query);
  if (!hits.length) return [];
  const { live, verified } = await validate(request, hits, hits.map(h => h.id));
  return live.map(h => verified.get(h.id)!);
}

// Verify the native model independently of the read tool's facts fallback.
export async function coverage(request: Request, bank: string, page: Page, required: string[]) {
  const note = await citations(request, bank, page);
  if (page.stale || !note || !required.length) return;
  const ids = note.links.map(l => l.id);
  if (new Set(ids).size !== ids.length || required.some(id => !ids.includes(id))) return;
  const { verified } = await validate(request, [], ids);
  if (!note.links.every(l => verified.get(l.id)?.text === l.text)) return;
  return { text: note.text, seen: note.seen, refreshed: note.refreshed, facts: ids.map(id => verified.get(id)!) };
}

type Fact = z.infer<typeof current>;
function hash(data: unknown) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(data)).digest("hex");
}

export function identities(rows: Fact[]) {
  return hash(rows.map(row => row.id).sort());
}

// HS 1.3.2 lacks a deletion-safe sequence. A late write and an unrelated
// deletion can preserve both count and max(updated_at). Verify the entire
// world set, in deterministic pages, until the store exposes a stronger guard.
const head = source.and(z.object({ updated_at: z.iso.datetime({ offset: true }) }));
export async function frontier(request: Request, incoming: Fact[] = []) {
  const rows: z.infer<typeof head>[] = [];
  let total: number | undefined;
  do {
    const offset = rows.length;
    const raw = await request("GET", "/memories/list?type=world&time_field=updated_at&limit=1000&offset=" + offset);
    const data = z.object({ items: z.array(z.object({ fact_type: z.literal("world") }).loose()).min(1).max(1000),
      total: z.number().int().positive(), offset: z.literal(offset) }).parse(raw);
    total ??= data.total;
    if (total !== data.total) return;
    for (const r of data.items) rows.push(head.parse({ ...r, type: r.fact_type }));
  } while (rows.length < total);
  const index = new Map(rows.map(r => [r.id, hash(source.parse(r))]));
  if (rows.length !== total || index.size !== total) return;
  const matches = (facts: Fact[]) => facts.every(f => index.get(f.id) === hash(source.parse(f)));
  const stamp = (group: typeof rows) => group.length.toString().padStart(4, "0") + ":" + hash(group);
  const previous = rows.filter(r => !incoming.some(f => f.id === r.id));
  const fresh = rows.filter(r => incoming.some(f => f.id === r.id));
  return { total, rows, now: stamp(rows), latest: rows[0], matches,
    incremental: !!previous.length && !!fresh.length && fresh.every(r =>
      Date.parse(r.updated_at) > Date.parse(previous[0].updated_at)),
    before: fresh.length === incoming.length && matches(incoming) ? stamp(previous) : undefined };
}

export function cursor(bank: string, page: Page, snapshot: string) {
  return hash([bank, ref(page), page.modelId]) + ":" + snapshot;
}

export async function evidence(request: Request, bank: string, page: Page,
  reviewed: (digest: string, progress: string) => Promise<boolean>) {
  const [hits, note, progress] = await Promise.all([
    lookup(request, page.title), citations(request, bank, page).catch(() => undefined),
    frontier(request).catch(() => undefined),
  ]);
  const ids = [...new Set([...hits.map(h => h.id), ...(note?.links.map(l => l.id) ?? [])])];
  if (!ids.length) return { status: "no_evidence" } as const;
  const { verified, live } = await validate(request, hits, ids);
  const cited = new Set(note?.links.map(link => link.id));
  const factsInNote = note?.links.map(l => verified.get(l.id)!);
  const seen = note?.seen && Date.parse(note.seen);
  const supported = note?.refreshed && typeof seen === "number" && factsInNote && progress && cited.size === note.links.length &&
    (!page.stale || (!cited.has(progress.latest.id) && Date.parse(progress.latest.updated_at) > seen)) &&
    progress.matches([...verified.values()]) && live.some(hit => cited.has(hit.id)) && live.length === hits.length && verified.size === ids.length &&
    note.links.every(link => verified.get(link.id)?.text === link.text) &&
    await reviewed(fingerprint(bank, page, { ...note, facts: factsInNote }) + ":" + identities(factsInNote),
      cursor(bank, page, progress.now));
  const selected = supported ? [...cited] : [...new Set(live.map(hit => hit.id))];
  const facts = selected.map(id => verified.get(id)!)
    .sort((a, b) => Date.parse(b.mentioned_at) - Date.parse(a.mentioned_at))
    .map(row => ({
      factId: row.id, documentId: row.document_id, messageId: row.metadata.message_id,
      sessionId: row.metadata.session_id, mentionedAt: row.mentioned_at, text: publicMemory(row.text),
    }));
  if (!facts.length) return { status: "no_evidence" } as const;
  const result = { page: ref(page), facts, coverage: "partial" } as const;
  return supported ? { ...result, status: "page", body: note.text } as const : { ...result, status: "facts" } as const;
}
