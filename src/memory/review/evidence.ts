import { z } from "zod";
import { and, eq, gt, asc, inArray } from "drizzle-orm";
import { sessions, messages, followUps, proactiveDeliveries } from "../../db/schema";
import { blocked, deniedDocuments } from "../barrier";
import { admitted, day, owned, type Account, type Fact, type Store } from "../pages/admission";
import { validate } from "../pages/evidence";
import { digest } from "../pages/ownership";
import { stamp } from "../pages/suggestions";
import type { Request } from "../pages/catalog";
import { dimension, code, event, rules, signalHash, type Context, type Code, type Event } from "./signals";

export const finding = z.strictObject({ code, support: z.array(z.int().positive()), against: z.array(z.int().positive()) });
type Finding = z.infer<typeof finding>;
export type Witness = { row: Fact; item: Event; backend?: string; basis?: Fact };
type Link = { backend?: string; id: string; hash: string; document: string; basis?: { id: string; hash: string } };
export type Entry = { scope?: Context; id: string; code: Code; support: Link[]; against: Link[]; until: number;
  source?: "explicit" | "operation" | "inferred"; status: "active" | "pending" | "conflict" | "observing"; confirmed?: boolean };
export type State = { current: Entry[]; revision: string };
const root = (a: Account) => a.prefix + ":topics:" + a.bank;
const link = (w: Witness): Link => ({ ...(w.backend && {backend:w.backend}), id: w.row.id, document: w.row.document_id, hash: stamp(w.row),
  ...(w.basis && { basis: { id: w.basis.id, hash: stamp(w.basis) } }) });

async function eligible(a: Account, redis: Store, facts: Fact[], receipts: Fact[]) {
  const hashes = await redis.eval("return redis.call('zrangebyscore',KEYS[1],ARGV[1],'+inf')",
    1, root(a) + ":signals", Date.now() - 30 * day) as string[];
  const fence = await deniedDocuments(a.db, a.bank);
  const allowed=facts.filter(f=>!blocked(fence,f.document_id,f.id,f.text));
  const heads=await redis.eval("return redis.call('hgetall',KEYS[1])",1,root(a)+":heads") as string[];
  const banned=await redis.eval("return redis.call('hkeys',KEYS[1])",1,root(a)+":bans") as string[];
  const rows = await owned(a, receipts.filter(f => Date.parse(f.mentioned_at) <= Date.now() + 60_000 &&
    hashes.includes(signalHash(f)) && !f.tags?.length &&
    !fence.has(f.document_id) && Date.parse(f.mentioned_at) > Date.now() - 30 * day));
  const rooms=rows.length ? await a.db.select({id:sessions.id,scope:sessions.scopeType}).from(sessions)
    .where(inArray(sessions.id,[...new Set(rows.map(f=>f.metadata.session_id))])) : [];
  const fences = await redis.eval("return redis.call('hgetall',KEYS[1])", 1, root(a) + ":withdrawals") as string[];
  const out: Witness[] = [];
  for (const row of rows) {
    if (await redis.get(root(a) + ":dismissed:" + stamp(row))) continue;
    const item = event.parse(JSON.parse(row.text));
    const basis = item.type === "declaration" ? allowed.find(f=>f.metadata.message_id===row.metadata.message_id && (!item.basis || digest(f.text)===item.basis)) : undefined;
    if (item.type === "declaration") {
      if(item.origin && !rooms.some(r=>r.id===row.metadata.session_id && r.scope===item.origin))continue;
      const key=dimension(item.outcome,item.scope);
      const head=heads.indexOf(key);
      const latest=head>=0?JSON.parse(heads[head+1]):undefined;
      const corroboration=item.kind==="inferred" && latest?.match===item.outcome && Date.parse(row.mentioned_at)>=latest.at;
      if (banned.includes(key) || item.kind==="sensitive" ||
         (head>=0 && !corroboration && latest.hash!==signalHash(row)) ||
         (item.kind==="explicit" && (head<0 || item.origin!=="main"))) continue;
      const slot = fences.indexOf(rules[item.outcome][0]);
      if (!basis || (slot >= 0 && Date.parse(row.mentioned_at) <= Number(fences[slot + 1]))) continue;
    }
    let backend: string | undefined;
    if (item.type === "reminder") {
      const [r] = await a.db.select({state: followUps.state, revision:followUps.revision,
        due:followUps.dueAt, updated:followUps.updatedAt}).from(followUps).where(and(
        eq(followUps.id,item.id),eq(followUps.namespace,a.prefix),eq(followUps.sessionId,row.metadata.session_id),
        eq(followUps.source,"user")));
      if (!r || r.revision!==item.revision || banned.includes(dimension(item.outcome==="scheduled"?"delivery":"reconcile"))) continue;
      const [delivery] = await a.db.select({at:proactiveDeliveries.deliveredAt}).from(proactiveDeliveries)
        .where(and(eq(proactiveDeliveries.followUpId,item.id),eq(proactiveDeliveries.revision,item.revision)));
      if (delivery && +delivery.at<=Date.now() && +delivery.at>=Date.parse(row.mentioned_at)) backend="delivered:"+delivery.at.toISOString();
      else if(r.revision===item.revision && (!item.due || +r.due===Date.parse(item.due))) {
        backend=r.state==="failed" && +r.updated<=Date.now() && +r.updated>=Date.parse(row.mentioned_at) ? "failed:"+r.updated.toISOString() : r.state==="ready"?"ready":undefined;
      }
      if(!backend) continue;
    }
    if (item.type === "feedback") {
      const prev = rows.find(f => f.metadata.message_id === item.previous &&
        f.metadata.session_id === row.metadata.session_id);
      if (!prev) continue;
      const start = Date.parse(prev.mentioned_at), end = Date.parse(row.mentioned_at);
      if(end < start || (end-start > day && item.domain!=="delivery")) continue;
      const [next] = await a.db.select({ id: messages.id }).from(messages)
        .where(and(eq(messages.sessionId, row.metadata.session_id), eq(messages.role, "user"),
          gt(messages.seq, a.db.select({ seq: messages.seq }).from(messages).where(eq(messages.id, item.previous)))))
        .orderBy(asc(messages.seq)).limit(1);
      if (next?.id !== row.metadata.message_id) continue;
    }
    out.push({ row, item, basis, backend });
  }
  return out.filter(w=>{
    const item=w.item;
    if(item.type!=="feedback")return true;
    const action=out.find(r=>r.row.metadata.message_id===item.previous);
    if(!action||action.item.type==="declaration"||action.item.type==="feedback")return false;
    if(item.domain!=="delivery")return true;
    if(action.item.type!=="reminder" || !action.backend?.includes(":"))return false;
    const delta=Date.parse(w.row.mentioned_at)-Date.parse(action.backend.slice(action.backend.indexOf(":")+1));
    return delta>=0 && delta<=day;
  });
}

export async function witnesses(a: Account, redis: Store, request: Request, facts: Fact[], deep: boolean) {
  const count = await redis.eval("return redis.call('zcard',KEYS[1])", 1, root(a) + ":signals");
  if (!count) return [];
  const result = await request("GET", "/memories/list?type=world&state=valid&time_field=updated_at&limit=" +
    (deep ? 96 : 48) + "&offset=0");
  const { items } = z.object({ items: z.array(z.object({ id: z.uuid() })).max(96) }).parse(result);
  if (!items.length) return [];
  const { verified } = await validate(request, [], items.map(i => i.id));
  return eligible(a, redis, facts, [...verified.values()]);
}

// No generated prose, HS based_on or second-hand observation is a witness.
// Require the actual prior action AND its immediately following evaluation.
function classify(value: Code, all: Witness[], scope?: Context) {
  const slot = rules[value][0];
  const support: Witness[] = [], against: Witness[] = [];
  for (const w of all) {
    const item = w.item;
    if (item.type === "declaration") {
      if (rules[item.outcome][0] !== slot || dimension(item.outcome,item.scope)!==dimension(value,scope)) continue;
      if (item.mode==="deny") { if(item.outcome===value) against.push(w); }
      else (item.outcome === value ? support : against).push(w);
    } else if (item.type === "feedback") {
      const action = all.find(f => f.row.metadata.message_id === item.previous);
      if (!action) continue;
      const { type, outcome } = action.item;
      const good = item.outcome === "helpful";
      if(type==="reminder" && action.item.type==="reminder"){
        if(item.domain!==value)continue;
        if(value==="reconcile" && outcome!=="scheduled")
          ((!good && outcome!=="checked") || (good && outcome==="checked") ? support : against).push(action,w);
        if(value==="delivery" && outcome==="scheduled")
          (!good && action.backend?.startsWith("failed:") ? support : against).push(action,w);
        continue;
      }
      if(item.domain && item.domain!==(type==="recall_memory"?"recall":"task")) continue;
      if (type === "recall_memory" && slot === "experience.recall") {
        if (value === "narrow" && outcome === "empty") (good ? against : support).push(action, w);
        if (value === "cite" && outcome === "found") (good ? support : against).push(action, w);
      }
      if ((type === "dispatch_async_task" || type === "get_task_status") &&
          (slot === "experience.task" || value === "workflow")) {
        if (value === "inspect" && (outcome === "invalid_task" || outcome === "failed")) (good ? against : support).push(action, w);
        if (value === "verify" && ((type === "get_task_status" && good) || (outcome === "pending" && !good)))
          support.push(action, w);
        if (value === "workflow") (good && (outcome === "completed" || outcome === "pending")
          ? support : against).push(action, w);
      }
    }
  }
  return { support, against };
}

export function audit(rows: Witness[], proposals: Finding[]) {
  const result: Entry[] = [];
  const slots = new Set<string>();
  for (const prop of proposals.slice(0, 12)) {
    const { code } = prop;
    if (code==="reconcile") continue;
    const slot = rules[code][0];
    const cited = [...new Set(prop.support)].map(n => rows[n - 1]);
    const first=cited[0]?.item;
    const scope=first?.type==="declaration"?first.scope:undefined;
    // A replacement starts a new evidence window only within the same context.
    const applicable=rows.filter(w=>w.item.type==="declaration" && rules[w.item.outcome][0]===slot &&
      dimension(w.item.outcome,w.item.scope)===dimension(code,scope));
    if (slot!=="persona.address" && applicable.some(w=>w.item.type==="declaration" && w.item.kind==="explicit" && w.item.origin==="main")) continue;
    const cutoff=Math.max(0,...applicable.filter(w=>w.item.type==="declaration" && w.item.mode==="replace")
      .map(w=>Date.parse(w.row.mentioned_at)));
    const classified = classify(code, rows.filter(w=>Date.parse(w.row.mentioned_at)>=cutoff),scope);
    const selectionKey=JSON.stringify([slot,scope]);
    if (slots.has(selectionKey) || !cited.length || cited.some(w => !classified.support.includes(w)) ||
        prop.against.some(n => !classified.against.includes(rows[n - 1]))) continue;
    const { support, against } = classify(code, cited,scope);
    if (support.length !== cited.length) continue;
    const cases = new Set(support.filter(w => w.item.type === "feedback" || w.item.type === "declaration")
      .map(w => w.row.metadata.message_id)).size;
    if (!cases) continue;
    if (code === "workflow") {
      const starts = new Set(support.flatMap(w => w.item.type === "dispatch_async_task" && w.item.task ? [w.item.task] : []));
      const complete = new Set(support.flatMap(w => w.item.type === "get_task_status" && w.item.task &&
        starts.has(w.item.task) ? [w.item.task] : []));
      if (complete.size < 2) continue;
    }
    const opposition = [...new Set([...classified.against, ...against])];
    const independent = new Set(support.filter(w=>w.item.type==="declaration" || w.item.type==="feedback")
      .map(w => w.row.metadata.session_id)).size >= 2;
    const objects=support.flatMap(w=>w.item.type==="reminder"?[w.item.id]:[]);
    if(new Set(objects).size!==objects.length)continue;
    const sideOnly=support.every(w=>w.item.type==="declaration" && w.item.origin==="side");
    const automatic = cases >= 2 && independent && !sideOnly && code !== "workflow" && slot !== "persona.address";
    if(sideOnly) continue;
    const links = support.map(link).sort((a, b) => a.id.localeCompare(b.id));
    const until = Math.min(...support.map(w => Date.parse(w.row.mentioned_at))) +
      (slot.startsWith("experience") ? 14 : 30) * day;
    if (until <= Date.now()) continue;
    result.push({ ...(scope && {scope}), id: digest([code, links]).slice(0, 16), code, support: links, against: opposition.map(link),
      until, status: opposition.length ? "conflict" : automatic ? "active" : "pending" });
    slots.add(selectionKey);
    if (result.length === 6) break;
  }
  return result;
}

export async function live(a: Account, redis: Store, request: Request, bank: Request, entries: Entry[]) {
  const links = entries.flatMap(e => [...e.support, ...e.against]);
  if (!links.length) return [];
  const ids = [...new Set(links.flatMap(l => l.basis ? [l.basis.id] : []))];
  const facts = ids.length ? [...(await validate(bank, [], ids)).verified.values()] : [];
  const rows = await validate(request, [], [...new Set(links.map(l => l.id))]);
  const current = await eligible(a, redis, await admitted(a, redis, facts), [...rows.verified.values()]);
  return backed(entries,current);
}

function backed(entries:Entry[],current:Witness[]) {
  return entries.filter(e => e.code!=="reconcile" && e.until > Date.now() && [...e.support, ...e.against].every(l =>
    current.some(w => digest(link(w)) === digest(l))));
}

// Direct preferences and narrow failure precautions are independently
// derivable from admitted rows. Never promote a model-authored finding here.
export function immediate(rows: Witness[]): Entry[] {
  const results: Entry[]=[];
  const seen=new Set<string>();
  for(const w of [...rows].sort((a,b)=>Date.parse(b.row.mentioned_at)-Date.parse(a.row.mentioned_at))) {
    const {item,backend}=w;
    const at=Date.parse(w.row.mentioned_at);
    let code:Code, scope:Context|undefined, source:Entry["source"], status:Entry["status"]="active";
    if(item.type==="declaration" && item.kind && item.kind!=="sensitive" && w.basis) {
      code=item.outcome; scope=item.scope;
      const k=dimension(code,scope);
      if(seen.has(k))continue;
      if(item.kind==="inferred") {
        if(rows.some(r=>r.item.type==="declaration" && r.item.kind==="explicit" &&
          dimension(r.item.outcome,r.item.scope)===k))continue;
        seen.add(k);
        const group=rows.filter(r=>r.item.type==="declaration" && r.item.kind==="inferred" && r.basis &&
          dimension(r.item.outcome,r.item.scope)===k);
        const {support,against}=classify(code,group,scope);
        if (!support.length) continue;
        const links=support.map(link);
        results.push({id:digest([code,links]).slice(0,16),code,scope,source:"inferred",
          status:against.length?"conflict":"observing",support:links,against:against.map(link),until:at+30*day});
        continue;
      }
      seen.add(k);
      if(item.mode==="deny" || item.origin==="side") continue;
      source="explicit";
      if(rules[code][0]==="persona.address")status="pending";
    } else if(item.type==="reminder" && backend) {
      if(item.outcome==="scheduled" && backend.startsWith("failed:"))code="delivery";
      else continue;
      if(seen.has(code))continue;
      seen.add(code);source="operation";
    } else continue;
    const until=at+(source==="operation"?14:30)*day;
    if (!(until>Date.now()))continue;
    const support=[link(w)];
    results.push({id:digest([code,support]).slice(0,16),support,against:[],code,scope,source,status,until});
  }
  return results;
}

// One read set per inspection. Reviewed links may have aged out of the recent window.
export async function currentSignals(a:Account,redis:Store,events:Request,bank:Request,entries:Entry[]) {
  const pins=entries.flatMap(e=>[...e.support,...e.against]);
  const recent=async(request:Request)=>{
    const list=await request("GET","/memories/list?type=world&state=valid&time_field=updated_at&limit=96&offset=0");
    return z.object({items:z.array(z.object({id:z.uuid()})).max(96)}).parse(list).items.map(i=>i.id);
  };
  const read=async(request:Request,ids:string[])=>ids.length ?
    [...(await validate(request,[],[...new Set(ids)])).verified.values()]:[];
  const count=await redis.eval("return redis.call('zcard',KEYS[1])",1,root(a)+":signals");
  if(!count)return {fresh:[],reviewed:[]};
  const rows=await read(events,[...await recent(events),...pins.map(l=>l.id)]);
  const declarations=rows.some(f=>{
    try { return event.safeParse(JSON.parse(f.text)).data?.type==="declaration"; }
    catch { return false; }
  });
  const facts=declarations?await read(bank,[...await recent(bank),...pins.flatMap(l=>l.basis?[l.basis.id]:[])]):[];
  const current=await eligible(a,redis,facts.length?await admitted(a,redis,facts):[],rows);
  return {fresh:immediate(current),reviewed:backed(entries,current)};
}
