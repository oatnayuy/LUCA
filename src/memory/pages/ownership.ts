import { blocked, deniedDocuments } from "../barrier";
import { owned, type Account, type Fact } from "./admission";
import { z } from "zod";
import { citations, fingerprint, validate, type coverage } from "./evidence";
import type Redis from "ioredis";
import { body, ref, type Page, type Request } from "./catalog";

type Store = Pick<Redis, "get" | "eval">;
export const managedKey = (root: string, id: string) => root + ":managed:" + id;
export const digest = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

async function version(request: Request, page: Page, expected?: string) {
  const text = await body(request, page);
  if (!text || (expected !== undefined && text !== expected.trim())) throw new Error("Page body changed");
  return digest([ref(page), page.modelId, text]);
}

// Absence is not permission. Only an acknowledged creation or a refresh of
// an already owned generation can mint a new receipt, never a title match.
export async function rememberGeneration(redis: Store, root: string, request: Request, page: Page, expected: string) {
  const stamp = await version(request, page, expected);
  const updated = await redis.eval(`
    local old = redis.call('get',KEYS[1])
    if old and string.sub(old,1,7) == 'locked:' then return 0 end
    redis.call('set',KEYS[1],ARGV[1]); return 1`, 1, managedKey(root, page.pageId), stamp);
  if (!updated) throw new Error("Page is locked");
}

export async function editable(redis: Store, root: string, request: Request, page: Page) {
  const saved = await redis.get(managedKey(root, page.pageId));
  return !!saved && !saved.startsWith("locked:") && saved === await version(request, page);
}

export const sourceKey = (root: string, id: string) => root + ":basis:" + id;
export const pageBasis = (facts: Fact[]) => JSON.stringify(facts.map(f => ({ id: f.id,
  hash: digest([f.document_id, f.metadata.message_id, f.metadata.session_id, f.text]) })));

// Keep the originating references beyond the short-lived discovery window.
// Read back only the explicitly cited IDs, including when listing titles.
export async function visiblePages(redis: Store, root: string, pages: Page[], hidden: Set<string>,
  account: Account, request: Request) {
  const sources = new Map<string, { id: string; hash: string }[]>();
  await Promise.all(pages.map(async p => {
    if (await redis.get(root + ":withdrawn:" + p.pageId)) hidden.add(p.pageId);
    const raw = await redis.get(sourceKey(root, p.pageId));
    if (raw) sources.set(p.pageId, JSON.parse(raw));
  }));
  if (sources.size) {
    const denied = await deniedDocuments(account.db, account.bank);
    const ids = [...new Set([...sources.values()].flat().map(l => l.id))];
    const valid = new Set<string>();
    for (let i = 0; i < ids.length; i += 96) {
      const result = await validate(request, [], ids.slice(i, i + 96));
      const rows = await owned(account, [...result.verified.values()]);
      for (const row of rows) if (!blocked(denied, row.document_id, row.id, row.text))
        valid.add(pageBasis([row]));
    }
    for (const [id, links] of sources)
      if (!links.length || !links.every(l => valid.has(JSON.stringify([l])))) hidden.add(id);
  }
  return pages.filter(p => !hidden.has(p.pageId));
}

export async function withdraw(redis: Store, root: string, request: Request, page: Page) {
  const stamp = await version(request, page);
  return redis.eval(`
    if redis.call('exists',KEYS[1],KEYS[2])>0 or redis.call('get',KEYS[3])~=ARGV[1] then return 0 end
    redis.call('set',KEYS[3],'locked:'..ARGV[1])
    redis.call('set',KEYS[4],1)
    redis.call('del',KEYS[5])
    return 1`, 5, root + ":lock", root + ":pages", managedKey(root, page.pageId),
    root + ":withdrawn:" + page.pageId, root + ":suggestions", stamp);
}

export async function setLocked(redis: Store, root: string, request: Request, page: Page, lock: boolean) {
  const stamp = await version(request, page);
  const k = managedKey(root, page.pageId);
  return !!await redis.eval(`
    local v = redis.call('get',KEYS[1])
    if not v then return 0 end
    if string.sub(v,1,7) == 'locked:' then v = string.sub(v,8) end
    local prefix = 'pending:' .. ARGV[1] .. ':'
    if v ~= ARGV[1] and string.sub(v,1,#prefix) ~= prefix then return 0 end
    redis.call('set',KEYS[1],ARGV[2] .. v); return 1`, 1, k, stamp, lock ? "locked:" : "");
}

// A rejected native generation is neither a review signature nor general write
// authority. Only a subsequent fresh, related write may repair this exact version.
export async function refreshReceipt(redis: Store, root: string, request: Request, page: Page,
  bank: string, incoming: string[], denied: (doc: string, id: string, text: string) => boolean) {
  const saved = await redis.get(managedKey(root, page.pageId));
  if (!saved || saved.startsWith("locked:")) return;
  const stamp = await version(request, page);
  if (saved === stamp) return saved;
  if (!incoming.length || !saved.startsWith("pending:" + stamp + ":")) return;
  const note = await citations(request, bank, page);
  if (!note) return;
  const { verified } = await validate(request, [], note.links.map(l => l.id));
  const facts = [...verified.values()];
  if (facts.length !== note.links.length || facts.some((f, i) => f.text !== note.links[i].text ||
      incoming.includes(f.document_id) || denied(f.document_id, f.id, f.text))) return;
  if (saved === "pending:" + stamp + ":" + fingerprint(bank, page, { ...note, facts })) return saved;
}

const instant = z.iso.datetime({ offset: true });
const written = z.object({
  operation_type: z.literal("refresh_mental_model"), status: z.literal("completed"),
  mental_model_id: z.string(), started_at: instant, completed_at: instant,
  result_metadata: z.object({ mental_model_id: z.string(), name: z.string(),
    outcome: z.literal("content_written"), content_len: z.number().int() }),
});

// The caller has checked the exact operation id, bank, dependencies, frontier
// and two matching reads. HS stamps history and the model in one transaction.
// Mere operation completion, title equality or a changed body is insufficient.
export async function writtenVersion(request: Request, bank: string, page: Page, previous: string,
  operation: unknown, note: NonNullable<Awaited<ReturnType<typeof coverage>>>) {
  const op = written.safeParse(operation).data;
  if (!op || !note.refreshed || op.mental_model_id !== page.modelId ||
      op.result_metadata.mental_model_id !== page.modelId || op.result_metadata.name !== page.title ||
      !(Date.parse(op.started_at) <= Date.parse(note.refreshed) &&
        Date.parse(note.refreshed) <= Date.parse(op.completed_at))) return;
  const path = "/mental-models/" + page.modelId;
  const [last] = z.array(z.object({ previous_content: z.string(), changed_at: instant }))
    .parse(await request("GET", path + "/history?limit=1"));
  if (!last || last.changed_at !== note.refreshed ||
      digest([ref(page), page.modelId, last.previous_content.trim()]) !== previous) return;
  const model = z.object({ id: z.string(), bank_id: z.string(), last_refreshed_at: instant,
    content: z.string(), reflect_response: z.object({ text: z.string(), outcome: z.literal("content_written") }) })
    .parse(await request("GET", path + "?detail=full"));
  if (model.id !== page.modelId || model.bank_id !== bank || model.last_refreshed_at !== note.refreshed ||
      model.content.trim() !== note.text || model.reflect_response.text.trim() !== note.text ||
      [...model.content].length !== op.result_metadata.content_len) return;
  return version(request, page, note.text);
}
