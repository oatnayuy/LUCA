import { dreamWorker, type DreamMode } from "./dream";
import { admitted, owned, type Account } from "./admission";
import { choice, consume, discover, type Command } from "./suggestions";
import { pageBasis, sourceKey, visiblePages, managedKey, refreshReceipt, writtenVersion, rememberGeneration, setLocked } from "./ownership";
import { deniedDocuments, blocked, hiddenPages, staleInputs, pageWritesHeld } from "../barrier";
import type { LanguageModel } from "ai";
import type Redis from "ioredis";
import { z } from "zod";
import type { Database } from "../../db";
import type { MemoryGoal, MemoryProvider } from "../interface";
import { receipt, recoverRequests } from "../requests";
import { memoryWriteLock } from "../scope";
import type { Decision, Turn } from "../topics";
import { connection, create, directory, initialize, reuse, type Request } from "./catalog";
import { citations, coverage, cursor, validate, fingerprint, identities, frontier, reviewKey, sources } from "./evidence";
import { resolve, selectPage, supported, type Target } from "./selection";

export type OrganizerConfig = { review?: import("../review/signals").Policy; suggestions?: boolean; dreaming?: DreamMode; db: Database; baseURL: string; apiKey?: string };
export type Organizer = ReturnType<typeof memoryOrganizer>;
const outcomes = {
  advisory:"仅供参考，未拆分或归档任何页面。",
  compared: "两页可能涉及同一专题，请对照原笔记。没有合并或修改页面。",
  protected: "页面已锁定、来源不明或已被手动修改，未覆盖原文。",
  expired: "建议已过期或已处理，请重新查看。", rejected: "已拒绝这条建议。",
  locked: "已锁定笔记。", unlocked: "已解除笔记锁定。",
  missing: "没有找到原笔记。要新建一份吗？",
  clarify: "请补充要整理的主题或具体内容。",
  incomplete: "暂时无法核对完整目录，未写入笔记。",
  unrelated: "", verified: "已核实笔记和所需来源。",
  failed: "笔记生成失败。", unknown: "暂时无法确认笔记已更新。",
};
export type Work = {
  id: string; sessionId: string; user: string; goal?: MemoryGoal; documents: string[];
  deferred: boolean; attempts: number; target?: Target; required?: string[];
  dependencies?: { id: string; document: string; session: string; message: string; text: string }[];
  control?: boolean; command?: Command; created?: boolean; updating?: boolean; discovered?: boolean; discoverAt?: string;
  proof?: { snapshot: string; previousCitations?: string; complete: boolean };
  receipt?: string;
  revision?: string; submitted?: boolean; operation?: string; outcome?: keyof typeof outcomes;
};

export function pageJobs(turns: Turn[], decision: Decision): Work[] {
  // Deferred claims may be retained later, but can never authorize a second
  // submission. Only a new authorized turn may create a thematic page.
  return turns.flatMap(t => {
    const documents = decision.facts?.filter(f => f.source.id === t.id && f.source.sessionId === t.sessionId)
      .map((_, i) => `turn-${t.id}-fact-${i}`) ?? [];
    const restricted = decision.restricted?.includes(t.id);
    if (t.noPage || (!t.goal && (restricted || !documents.length))) return [];
    return [{ id: t.id, sessionId: t.sessionId, user: t.user, goal: t.goal, documents,
      deferred: restricted || decision.deferred.includes(t.id), attempts: 0 }];
  });
}

const refreshKey = (root: string, page: string, turn: string) => root + ":refresh:" + page + ":" + turn;
const operation = z.object({ operation_id: z.string(), status: z.string(), mental_model_id: z.string().nullish() });

type Review = (id: string, change?:
  | { previous: string; pending: string }
  | { from: string; to?: string }
  | { digest: string; progress: string; basis: string; previous?: string; stamp?: string }) => Promise<string | undefined>;

async function advance(job: Work, request: Request, bank: string, model: LanguageModel, signal: AbortSignal,
  checkpoint: () => Promise<void>, review: Review, hidden: Set<string>, denied: Set<string>,
  redis: Pick<Redis, "get" | "eval">, root: string, account: Account): Promise<Work["outcome"]> {
  if (job.deferred) return "clarify";
  const catalog = await directory(request, !job.submitted);
  const observed = catalog.pages; // Include hidden identities in the race check, never in selection.
  catalog.pages = job.submitted ? catalog.pages.filter(p => !hidden.has(p.pageId))
    : await visiblePages(redis, root, observed, hidden, account, request);
  if (!job.submitted) {
    const cmd = job.command;
    if (job.control && !cmd) return "expired";
    if (cmd && "id" in cmd) {
      const target = catalog.pages.find(p => p.pageId === cmd.id && p.modelId === cmd.model && p.title === cmd.title);
      if (!target || !await setLocked(redis, root, request, target, cmd.action === "lock")) return "protected";
      return cmd.action === "lock" ? "locked" : "unlocked";
    }
    const suggested = cmd && await choice(redis, root, request, denied, catalog.pages, cmd, account);
    if (cmd && !suggested) return "expired";
    if (cmd && (cmd.action === "reject" || suggested?.draft.kind === "compare" || suggested?.draft.kind==="split" || suggested?.draft.kind==="archive")) {
      if (!await consume(redis, root, request, denied, catalog.pages, cmd, account)) return "expired";
      return cmd.action === "reject" ? "rejected" : suggested?.draft.kind==="compare"?"compared":"advisory";
    }
    const propose = !job.goal && !job.discovered && job.discoverAt && job.discoverAt === job.revision && job.documents.length;
    if (!job.goal && !catalog.pages.length && !propose) return "unrelated";
    if (job.goal === "append" && !catalog.pages.length) return "missing";
    const subject = suggested?.draft.title ?? job.user;
    const facts = suggested?.facts ?? (catalog.missing ? [] : await sources(request, subject.slice(0, 500)));
    if (!job.documents.every(doc => facts.some(f => f.document_id === doc &&
        f.metadata.session_id === job.sessionId && f.metadata.message_id === job.id))) return;
    if (facts.some(f => blocked(denied, f.document_id, f.id, f.text))) return "incomplete";
    const incoming = facts.filter(f => job.documents.includes(f.document_id) &&
      f.metadata.session_id === job.sessionId && f.metadata.message_id === job.id);
    if (propose) {
      job.discovered = true;
      try { await discover(redis, root, request, model, signal, job.revision!, incoming, catalog.pages, denied, account); }
      catch { console.warn("page_suggestion_failed"); }
    }
    if (!job.goal && !catalog.pages.length) return "unrelated";
    const append = suggested?.draft.kind === "append";
    const selection = await selectPage(model, signal, subject, append ? "append" : job.goal, catalog.pages, facts, job.documents);
    const scan = await frontier(request, incoming).catch(() => undefined);
    if (suggested && !scan?.matches(facts)) return "expired";
    // HS can independently retrieve world rows outside the cited subset.
    // Even an approved title cannot authorize foreign or masked material.
    if (suggested && scan && (scan.rows.some(f => blocked(denied, f.document_id, f.id, f.text)) ||
      (await owned(account, scan.rows)).length !== scan.total)) return "incomplete";
    const { before, now, total, incremental } = scan ?? {};
    if (selection.unaffected && incoming.length && before && now) {
      for (const page of selection.unaffected) {
        if (selection.target && (selection.target.pageId === page.pageId ||
            (!selection.target.pageId && resolve([page], selection.target)))) continue;
        if (!page.failed) await review(page.pageId, { from: cursor(bank, page, before), to: cursor(bank, page, now) });
      }
    }
    if ("outcome" in selection) return selection.outcome;
    if (suggested && selection.target.pageId !== suggested.draft.pages?.[0]?.pageId) return "expired";
    const force = append || selection.force;
    // Preserve the approved subject and all its sources.
    const target: Target = suggested && !selection.target.pageId
      ? { title: suggested.draft.title, folder: suggested.draft.folder } : selection.target;
    const required = suggested ? facts.map(f => f.id) : selection.required;
    if (suggested && selection.required.length !== facts.length) return "clarify";
    if (suggested && (!cmd || cmd.expires <= Date.now() || !now)) return "expired";
    const current = await directory(request);
    const page = resolve(current.pages, target);
    if (suggested && (page?.pageId !== suggested.draft.pages?.[0]?.pageId ||
      !await choice(redis, root, request, denied, current.pages.filter(p => !hidden.has(p.pageId)), cmd!, account))) return "expired";
    if (page && hidden.has(page.pageId)) return "incomplete";
    // Reconsider concurrent changes before allocating a synonym.
    if (!page && current.pages.some(p => !observed.some(o => o.pageId === p.pageId && o.title === p.title))) return;
    const ready = page ? current : await initialize(request, current);
    if (!page && ready.pages.some(p => !current.pages.some(o => p.pageId === o.pageId && p.title === o.title))) return;
    job.target = page ?? target;
    job.required = required;
    job.dependencies = facts.filter(f => required.includes(f.id)).map(f => ({
      id: f.id, text: f.text, document: f.document_id, session: f.metadata.session_id, message: f.metadata.message_id,
    }));
    if (!now || !before) return "unknown";
    const previousCitations = page && await review(page.pageId, { from: cursor(bank, page, before) });
    const classified = new Set([...required, ...selection.excluded
      .filter(f => !job.documents.includes(f.document_id)).map(f => f.id)]);
    job.proof = { snapshot: now, previousCitations, complete: classified.size === total };
    // A crash after sending a mutation must resume at read-back, never POST again.
    if (page) {
      if (await redis.get(refreshKey(root, page.pageId, job.id))) return "unknown";
      job.receipt = await refreshReceipt(redis, root, request, page, bank, incremental ? job.documents : [],
        (doc, id, text) => blocked(denied, doc, id, text));
      if (!job.receipt) return "protected";
      job.updating = true;
      await review(page.pageId);
    }
    // A transient model/HS read failure must not spend the user's choice.
    if (cmd && !await consume(redis, root, request, denied, (await directory(request)).pages.filter(p => !hidden.has(p.pageId)), cmd, account)) return "expired";
    job.submitted = true;
    await checkpoint();
    const result = page ? await reuse(request, page, force, !job.receipt?.startsWith("pending:") && !!previousCitations && incremental && !page.failed)
      : await create(request, ready, target.folder, target.title);
    job.operation = "operation" in result ? result.operation ?? undefined : undefined;
    // create already re-reads the committed page. The next poll resolves
    // its identity against the live tree before trusting any operation.
    if ("modelId" in result) {
      job.created = result.status === "created";
      job.target = { ...result.page, modelId: result.modelId };
      if (result.status === "created" && classified.size === facts.length) job.proof.complete = true;
    }
    await checkpoint();
    return;
  }
  const page = job.target && resolve(catalog.pages, job.target);
  if (!page || !job.required || page.folder !== job.target?.folder) return;
  job.target = page;
  let rawOperation: unknown;
  if (job.operation) {
    rawOperation = await request("GET", "/operations/" + encodeURIComponent(job.operation));
    const op = operation.parse(rawOperation);
    if (op.operation_id !== job.operation || (op.mental_model_id && op.mental_model_id !== page.modelId)) return "unknown";
    if (op.status === "failed" || op.status === "cancelled") return "failed";
    if (op.status !== "completed") return;
  }
  if (page.failed) return "failed";
  if (page.stale) return;
  const required = job.required;
  let note = await coverage(request, bank, page, required);
  const missing = !note;
  // Native citations sometimes omit an input. Never sign those bytes, but
  // distinguish a proven system write from a manual edit. Validate both sets
  // independently; the missing links may not be invented or treated as cited.
  let dependencies = note?.facts;
  if (!note && job.updating && job.receipt && job.operation) {
    const links = await citations(request, bank, page);
    if (!links) return "unknown";
    note = await coverage(request, bank, page, links.links.map(l => l.id));
    dependencies = [...(await validate(request, [], required)).verified.values()];
  }
  if (!note || !dependencies) return job.operation ? "unknown" : undefined;
  if (!job.dependencies?.length || !job.dependencies.every(d => dependencies.some(f => f.id === d.id &&
      f.text === d.text && f.document_id === d.document && f.metadata.session_id === d.session &&
      f.metadata.message_id === d.message))) return "unknown";
  if ([...note.facts, ...dependencies].some(f => blocked(denied, f.document_id, f.id, f.text))) return "incomplete";
  if (job.control && (await admitted(account, redis, dependencies.filter(f => required.includes(f.id)))).length !== required.length)
    return "expired";
  const approved = !missing && await supported(model, signal, job.control ? page.title : job.user, required, note);
  // A negative audit must revoke even an older signature for the same bytes.
  if (!approved) await review(page.pageId);
  const latest = resolve((await directory(request)).pages, page);
  if (!latest || latest.stale || latest.failed) return "unknown";
  const final = await coverage(request, bank, latest, missing ? note.facts.map(f => f.id) : required);
  const digest = fingerprint(bank, page, note);
  if (!final || fingerprint(bank, latest, final) !== digest) return "unknown";
  const progress = await frontier(request).catch(() => undefined);
  const proof = job.proof;
  if (!progress?.matches(final.facts) || !progress.matches(dependencies) || !final.refreshed || !final.seen || (proof && proof.snapshot !== progress.now)) return "unknown";
  const prior = final.facts.filter(f => !job.documents.includes(f.document_id));
  const continuous = proof?.previousCitations === identities(prior) &&
    job.documents.every(doc => final.facts.some(f => f.document_id === doc &&
      f.metadata.session_id === job.sessionId && f.metadata.message_id === job.id));
  // A new page starts from HS's first full generation. An existing page
  // cannot reset a gap unless every row is cited or explicitly excluded.
  const complete = final.facts.length === progress.total || continuous || proof?.complete;
  const repairing = job.receipt?.startsWith("pending:");
  if (job.control && (await owned(account, final.facts)).length !== final.facts.length) return "expired";
  const signature = { basis: pageBasis(final.facts), digest: digest + ":" + identities(final.facts), progress: cursor(bank, latest, progress.now) };
  if (!approved || !complete || repairing) {
    if (!job.updating || !job.operation || !job.receipt || !proof) return "unknown";
    const priorStamp = repairing ? job.receipt.split(":")[1] : job.receipt;
    const stamp = await writtenVersion(request, bank, latest, priorStamp, rawOperation, final);
    if (!stamp) return "unknown";
    if (!approved || !complete) {
      await review(page.pageId, { previous: job.receipt, pending: "pending:" + stamp + ":" + digest });
      return "unknown";
    }
    await review(latest.pageId, { ...signature, previous: job.receipt, stamp });
    return "verified";
  }
  await review(latest.pageId, signature);
  if (job.created || job.updating) await rememberGeneration(redis, root, request, latest, final.text);
  return "verified";
}

export function memoryOrganizer(config: OrganizerConfig, prefix: string, redis: Pick<Redis, "get" | "eval">,
  model: LanguageModel, ingest: MemoryProvider["ingestTurnAsync"]) {
  const root = prefix + ":topics:";
  async function step(bank: string) {
    const token = crypto.randomUUID();
    const keys = [memoryWriteLock(prefix, bank), root + bank + ":pages", root + "pages:due"];
    const raw = await redis.eval(`
      local job = redis.call('lindex', KEYS[2], 0)
      if not job then redis.call('zrem', KEYS[3], ARGV[1]); return nil end
      if not redis.call('set', KEYS[1], ARGV[2], 'NX', 'PX', 60000) then return nil end
      return job`, 3, ...keys, bank, token) as string | null;
    if (!raw) return;
    const signal = AbortSignal.timeout(45_000);
    const job: Work = JSON.parse(raw);
    const account = { db: config.db, prefix, bank };
    const revision = root + bank + ":revision";
    const review: Review = async (id, change) => {
      const key = reviewKey(prefix, bank, id);
      const result = await redis.eval(`
        if redis.call('get', KEYS[1]) ~= ARGV[1] or
           (redis.call('get', KEYS[3]) or '0') ~= ARGV[2] then return 0 end
        redis.call('unlink', KEYS[5])
        if ARGV[3] == 'reject' then
          if redis.call('get', KEYS[6]) ~= ARGV[4] then return 0 end
          redis.call('del', KEYS[2], KEYS[4])
          redis.call('set', KEYS[6], ARGV[5])
        elseif ARGV[3] == 'check' then
          local signed = redis.call('get', KEYS[2]) or ''
          local old = redis.call('get', KEYS[4])
          if #signed ~= 132 or string.sub(signed, 1, 3) ~= 'v5:' or
             (old ~= 'baseline:' .. ARGV[4] and old ~= 'advanced:' .. ARGV[4]) then return '' end
          if ARGV[5] ~= '' then redis.call('set', KEYS[4], 'advanced:' .. ARGV[5]) end
          return string.sub(signed, -64)
        elseif ARGV[3] == 'sign' then
          if ARGV[6] ~= '' then
            if redis.call('get', KEYS[6]) ~= ARGV[6] then return 0 end
            redis.call('set', KEYS[6], ARGV[7])
          end
          if ARGV[9]=='1' or redis.call('exists',KEYS[7])==1 then redis.call('set',KEYS[7],ARGV[8]) end
          redis.call('mset', KEYS[2], 'v5:' .. ARGV[4], KEYS[4], 'baseline:' .. ARGV[5])
        else redis.call('del', KEYS[2], KEYS[4]) end
        return ''`, 7, keys[0], key, revision, key + ":checked", key + ":excluded", managedKey(root + bank, id),
        sourceKey(root + bank, id), token, job.revision ?? "",
        ...(!change ? ["clear"] : "pending" in change ? ["reject", change.previous, change.pending] :
          "from" in change ? ["check", change.from, change.to ?? ""] :
          ["sign", change.digest, change.progress, change.previous ?? "", change.stamp ?? "", change.basis, job.control ? "1" : "0"]));
      if (typeof result !== "string") throw new Error("Lost page lease or revision");
      return result || undefined;
    };
    const check = async () => {
      if (await redis.get(keys[0]) !== token) throw new Error("Lost page lease");
      signal.throwIfAborted();
    };
    const remote = connection(config.baseURL, config.apiKey, bank, signal);
    const checked: Request = async (...args) => { await check(); return remote(...args); };
    const request: Request = async (...args) => {
      // Selection may have spent seconds waiting on a model. Check again
      // immediately before submitting any native generation.
      if (args[0] === "POST" && (args[1] === "/pages" || args[1].endsWith("/refresh")) &&
        await pageWritesHeld(config.db, bank, undefined, checked)) throw new Error("Page sources changed");
      if (job.control && args[0] === "POST" && (args[1] === "/pages" || args[1].endsWith("/refresh"))) {
        const denied = await deniedDocuments(config.db, bank);
        const { verified } = await validate(checked, [], job.required!);
        const live = await admitted(account, redis, [...verified.values()]);
        if (job.revision !== await redis.get(revision) || !job.command || !("expires" in job.command) ||
            job.command.expires <= Date.now() || !job.dependencies?.every(d => live.some(f => f.id === d.id &&
              f.document_id === d.document && f.metadata.message_id === d.message && f.metadata.session_id === d.session &&
              f.text === d.text && !blocked(denied, d.document, d.id, d.text)))) throw new Error("Expired suggestion");
        const page = resolve((await directory(checked)).pages, job.target!);
        if (page?.pageId !== job.target?.pageId || (page && await refreshReceipt(redis, root + bank, checked,
          page, bank, [], () => true) !== job.receipt)) throw new Error("Suggestion target changed");
      }
      if (args[0] === "POST" && args[1].endsWith("/refresh") && job.receipt && job.target?.pageId) {
        const id = job.target.pageId;
        if (job.receipt.startsWith("pending:")) {
          const page = resolve((await directory(checked)).pages, job.target);
          const denied = await deniedDocuments(config.db, bank);
          if (!page || (await hiddenPages(config.db, bank)).has(id) ||
              await refreshReceipt(redis, root + bank, checked, page, bank, job.documents,
                (doc, unit, text) => blocked(denied, doc, unit, text)) !== job.receipt)
            throw new Error("Recovery version changed");
        }
        const ok = await redis.eval(`
          if redis.call('get',KEYS[1]) ~= ARGV[1] or redis.call('get',KEYS[2]) ~= ARGV[2] or
             (redis.call('get',KEYS[3]) or '0') ~= ARGV[3] then return 0 end
          return redis.call('set',KEYS[4],1,'EX',86400,'NX')`,
          4, keys[0], managedKey(root + bank, id), revision, refreshKey(root + bank, id, job.id),
          token, job.receipt, job.revision!);
        if (!ok) throw new Error("Stale or duplicate page refresh");
      }
      return checked(...args);
    };
    const checkpoint = async (remove = false) => {
      const ok = await redis.eval(`
        if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
        if ARGV[2] == '' then redis.call('lpop', KEYS[2])
        else redis.call('lset', KEYS[2], 0, ARGV[2]) end
        if redis.call('llen', KEYS[2]) == 0 then redis.call('zrem', KEYS[3], ARGV[3])
        else redis.call('zadd', KEYS[3], ARGV[4], ARGV[3]) end
        return 1`, 3, ...keys, token, remove ? "" : JSON.stringify(job), bank,
        Date.now() + (remove ? 0 : Math.min(6000, job.attempts * 1000)));
      if (!ok) throw new Error("Lost page lease");
    };
    try {
      if ((await staleInputs(config.db, bank, [job])).size) return await checkpoint(true);
      const hidden = await hiddenPages(config.db, bank);
      // HS page generation reads the bank independently. Do not submit it
      // while a withheld document could become fresh grounding.
      const restricted = await pageWritesHeld(config.db, bank, undefined, job.control ? undefined : request).catch(() => true);
      const report = job.goal && await receipt(config.db, prefix, bank, job);
      if (job.goal && !report) return await checkpoint(true);
      const fact = job.control ? "" : job.documents.length ? "已保存本轮事实。" : "本轮没有新增事实。";
      if (job.goal === "remember") {
        await report?.(fact + (job.deferred ? outcomes.clarify : ""), true);
        job.goal = undefined;
      }
      if (restricted) {
        if (++job.attempts < 4) return await checkpoint();
        if (job.goal) { job.outcome = "incomplete"; await report?.(fact + outcomes.incomplete, true); }
        else console.warn("memory_page_sources_unverified", { attempts: job.attempts });
        return await checkpoint(true);
      }
      job.attempts++;
      try {
        // A late operation must not bless a generation from before a newer write.
        const current = await redis.get(revision) ?? "0";
        if (!job.submitted) job.revision = current;
        job.outcome = job.revision === current
          ? await advance(job, request, bank, model, signal, checkpoint, review, hidden, await deniedDocuments(config.db, bank), redis, root + bank, account) : "unknown";
      } catch {
        console.warn("memory_page_check_failed", { attempt: job.attempts });
      }
      if (!job.outcome && job.attempts >= (job.submitted ? 16 : 4)) job.outcome = "unknown";
      await check();
      if (job.goal) {
        const status = job.outcome ? outcomes[job.outcome] : job.operation ? "笔记生成中。" : "笔记结果待确认。";
        await report?.(fact + status, !!job.outcome);
      }
      await checkpoint(!!job.outcome);
    } finally {
      await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('del', KEYS[1]) end", 1, keys[0], token);
    }
  }
  const idle = config.dreaming === "idle";
  const dream = config.suggestions && (idle || config.dreaming === "on-demand")
    ? dreamWorker(config, prefix, redis, idle) : undefined;
  return { step, config, suggestions: config.suggestions, dream, idle, recover: () => recoverRequests(config.db, prefix, ingest) };
}
