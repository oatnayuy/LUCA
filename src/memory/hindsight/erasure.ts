import { z } from "zod";
import type { ErasureTarget } from "../../db/schema";
import type { Request } from "../pages/catalog";

export const digest = (data: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(data)).digest("hex");

const unit = z.object({
  id: z.uuid(), document_id: z.string().nullable(), text: z.string(), fact_type: z.string(),
  state: z.string(), metadata: z.object({ session_id: z.string().optional(), message_id: z.string().optional() }),
  mentioned_at: z.string().nullish(), tags: z.array(z.string()).nullish(), edited_at: z.string().nullish(), updated_at: z.string().nullish(),
});
export type Source = z.infer<typeof unit>;

// No similarity cutoff. Reject incomplete or unstable inventories instead of
// pretending that the top matches are the whole subject.
export async function inventory(request: Request) {
  const rows: Source[] = [];
  for (const state of ["valid", "invalidated"]) {
    let offset = 0, total: number | undefined;
    do {
      const result = z.object({ total: z.int().nonnegative(), offset: z.int().optional(), items: z.array(unit).max(120) })
        .parse(await request("GET", "/memories/list?type=world&time_field=updated_at&limit=120&state=" + state + "&offset=" + offset));
      total ??= result.total;
      if (total !== result.total || (result.offset ?? 0) !== offset || (!result.items.length && offset < total) ||
          result.items.some(r => r.fact_type !== "world" || r.state !== state)) throw new Error("Unstable inventory");
      offset += result.items.length;
      if (offset > total) throw new Error("Invalid inventory count");
      rows.push(...result.items);
    } while (offset < total);
  }
  if (new Set(rows.map(r => r.id)).size !== rows.length) throw new Error("Duplicate inventory entry");
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

export function targetFor(row: Source): ErasureTarget | undefined {
  const message = row.metadata.message_id;
  if (row.fact_type !== "world" || row.state !== "valid" || row.edited_at || row.tags?.length || !row.document_id ||
      !z.uuid().safeParse(message).success || !message || !z.uuid().safeParse(row.metadata.session_id).success ||
      !row.document_id.startsWith("turn-" + message + "-fact-") ||
      !/^\d+$/.test(row.document_id.slice(("turn-" + message + "-fact-").length))) return;
  return { unit: row.id, document: row.document_id, message, digest: digest(row) };
}

export async function intact(request: Request, bank: string, target: ErasureTarget, rows: Source[]) {
  const same = rows.filter(r => r.document_id === target.document);
  if (same.length !== 1 || same[0].id !== target.unit || digest(same[0]) !== target.digest) return false;
  const doc = z.object({ id: z.string(), bank_id: z.string(), original_text: z.string().nullable(),
    tags: z.array(z.string()).nullish(), memory_unit_count: z.number(), attachments: z.array(z.unknown()).nullish(), file_storage_key: z.string().nullish(),
  }).parse(await request("GET", "/documents/" + encodeURIComponent(target.document)));
  return doc.bank_id === bank && doc.id === target.document && !doc.file_storage_key && !doc.tags?.length &&
    !doc.attachments?.length && doc.memory_unit_count === 1 && doc.original_text === same[0].text;
}

// A lost DELETE response is recoverable. A permission failure, proxy 404 or
// changed document is never evidence of successful deletion.
export async function remove(request: Request, bank: string, target: ErasureTarget) {
  const path = "/documents/" + encodeURIComponent(target.document);
  const rows = await inventory(request);
  if (rows.some(r => r.document_id === target.document)) {
    if (!await intact(request, bank, target, rows)) return false;
    await request("DELETE", path, undefined, 5000);
  }
  const doc = await request("GET", path);
  const result = z.object({ missing: z.array(z.string()) }).parse(await request("POST", "/memories/get", { ids: [target.unit] }));
  return doc === null && result.missing.includes(target.unit) &&
    !(await inventory(request)).some(r => r.document_id === target.document || r.id === target.unit);
}

const separator = /[，,。.!！?？；;、\n]/u;

// Only remove a unique, complete clause, never an isolated value, substring
// of a name or a negation. Keep the original sentence terminator if possible.
export function excision(row: Source, quote: string) {
  const clause = quote.trim().replace(/^[，,。.!！?？；;、\s]+|[，,。.!！?？；;、\s]+$/gu, "");
  const text = row.text;
  if (!clause || !row.mentioned_at || !row.metadata.session_id || !Number.isFinite(Date.parse(row.mentioned_at))) return;
  let start = text.indexOf(clause);
  if (start < 0 || start !== text.lastIndexOf(clause)) return;
  let end = start + clause.length;
  while (start && /[ \t]/.test(text[start - 1])) start--;
  while (end < text.length && /[ \t]/.test(text[end])) end++;
  if ((start && !separator.test(text[start - 1])) || (end < text.length && !separator.test(text[end]))) return;
  if (end < text.length && /\S/u.test(text.slice(end + 1))) end++;
  else if (start) {
    if (/[，,；;、]/u.test(text[start - 1])) start--;
    else end = text.length;
  }
  const keep = text.slice(0, start) + text.slice(end);
  if (!/[\p{L}\p{N}]/u.test(keep) || keep.includes(clause) || keep.trim() !== keep) return;
  return { keep, edit: { start, end, hash: digest(keep), session: row.metadata.session_id, at: row.mentioned_at } };
}

// A same-ID retain is not a transaction with LUCA. Never issue DELETE first.
// After a lost response accept only the exact intended successor. Missing,
// archived, concurrent or duplicated records remain quarantined.
export async function replaceFact(request: Request, bank: string, target: ErasureTarget) {
  const edit = target.edit!;
  const path = "/memories";
  let rows = await inventory(request);
  const previous = rows.find(r => r.id === target.unit);
  if (previous) {
    if (previous.metadata.session_id !== edit.session || previous.mentioned_at !== edit.at ||
        !await intact(request, bank, target, rows)) return false;
    const content = previous.text.slice(0, edit.start) + previous.text.slice(edit.end);
    if (!content || digest(content) !== edit.hash) return false;
    const result = z.object({ success: z.literal(true), bank_id: z.string(), items_count: z.literal(1),
      async: z.literal(false) }).parse(await request("POST", path, { async: false, items: [{
      content, document_id: target.document, timestamp: edit.at,
      metadata: { message_id: target.message, session_id: edit.session },
      entities: [], resolve_entities: false,
    }] }, 8000));
    if (result.bank_id !== bank) return false;
    rows = await inventory(request);
  }
  const next = rows.find(r => r.document_id === target.document);
  if (!next || rows.some(r => r.id === target.unit) || digest(next.text) !== edit.hash ||
      next.metadata.session_id !== edit.session || next.metadata.message_id !== target.message ||
      next.mentioned_at !== edit.at) return false;
  const successor = targetFor(next);
  if (!successor || !await intact(request, bank, successor, rows)) return false;
  const read = z.object({ missing: z.array(z.string()), items: z.record(z.string(), z.object({
    text: z.string(), document_id: z.string(), state: z.literal("valid") })) })
    .parse(await request("POST", "/memories/get", { ids: [target.unit, next.id] }));
  if (read.missing.length !== 1 || read.missing[0] !== target.unit || read.items[target.unit] ||
      read.items[next.id]?.document_id !== target.document || read.items[next.id].text !== next.text) return false;
  edit.unit = next.id;
  return true;
}
