import { commandPattern } from "../memory/review/runtime";
import { observation as actionReceipt, type Event } from "../memory/review/signals";
import { tool } from "ai";
import { z } from "zod";
import { barrier, maskReply } from "../memory/barrier";
import { memoryKey } from "../memory/scope";
import { startObservation } from "@langfuse/tracing";
import { and, asc, desc, eq, gt, isNull, isNotNull, sql } from "drizzle-orm";
import type Redis from "ioredis";
import { appendUserMessage, assemble } from "../context/assembler";
import { compact, rebuildArchive } from "../context/compactor";
import type { Summarize } from "../context/compactor";
import type { Database, DbTransaction } from "../db";
import { originalUserText } from "../context/untrusted";
import { registerMemory } from "../memory/requests";
import { discoveryTurns, erasures, messages, proactiveDeliveries, sessions } from "../db/schema";
import type { NewMessage, Session } from "../db/schema";
import { untilAborted } from "../llm/abort";
import { routeStream } from "../llm/provider";
import type { ModelV4 } from "../llm/provider";
import { estimateTokens } from "../llm/tokens";
import type { TraceParent } from "../llm/telemetry";
import type { MemoryProvider, MemorySession } from "../memory/interface";
import type { MemoryPages } from "../memory/pages";
import { memoryPageTurn } from "../memory/pages/tools";
import { mergeReplyStyle, readReplyStyle } from "../memory/replyStyle";
import type { StyleChange } from "../memory/replyStyle";
import { preference } from "../proactive/care";
import { discoverable } from "../proactive/discovery";
import { scheduleTools } from "../proactive/schedule";
import type { ProactiveConfig } from "../proactive/config";
import { controlTools } from "../orchestrator/controlTools";
import type { TaskDispatch } from "../orchestrator/controlTools";
import { orchestrate } from "../orchestrator/loop";
import { sideHistoryTools, type AllowedSideRooms } from "../orchestrator/sideHistory";
import type { Generation } from "./debouncer";
import type { Guardrails } from "./guardrails";
import { recoveredText, streamKeys } from "./streamBuffer";
import type { Terminal } from "./streamBuffer";

export type TurnTiming = {
  id: string; claimStarted: number; claimEnded: number; contextMs: number;
  beforeTokens: number; afterTokens: number; compacted: boolean;
};

export function createGenerator(options: {
  db: Database;
  redis: Redis;
  prefix: string;
  memory: MemoryProvider;
  memoryPages?: MemoryPages;
  models: { primary: ModelV4; fallback: ModelV4; gate?: ModelV4 };
  summarize(metadata: Record<string, string>, parent: TraceParent): Summarize;
  threshold: number;
  keepRecentTokens: number;
  dispatch: TaskDispatch;
  guardrails: Guardrails;
  allowPing?: boolean;
  allowedSideRooms?: AllowedSideRooms;
  sideStyle?: { mode: "turn"; local?: (room: MemorySession) => StyleChange | undefined };
  proactive?: ProactiveConfig;
  onTiming?(timing: TurnTiming): void;
}) {
  const { db, memory } = options;
  const bootstraps = new Map<string, Promise<string | undefined>>();

  const refreshSide = (session: Session) => options.sideStyle?.mode === "turn" && session.scopeType === "side";

  async function turnStyle({ id, userId, scopeType }: Session, signal: AbortSignal) {
    let shared = "";
    try {
      const raw = await untilAborted(memory.getSnapshot(userId, "side", { throwOnError: true }),
        AbortSignal.any([signal, AbortSignal.timeout(250)]));
      shared = readReplyStyle(raw);
    } catch {
      signal.throwIfAborted();
      // An unavailable store may hide a withdrawal. Never resurrect the frozen value.
    }
    try {
      const local = options.sideStyle?.local?.({ id, userId, scopeType });
      return local ? readReplyStyle(mergeReplyStyle(shared, [local]) ?? shared) : shared;
    } catch {
      // A broken local override must not promote shared defaults over room settings.
      console.warn("side_style_unavailable");
      return "";
    }
  }

  // A frozen Main can outlive a correction written in a different room.
  // Keep only bounded, local cache stamps. A restart or another gateway
  // simply rechecks the snapshot. Side snapshots retain their style policy.
  const stamps = new Map<string, { revision: string; digest: number | bigint }>();
  async function readSnapshot(session: Session) {
    const { id, userId, scopeType, frozenMemorySnapshot } = session;
    const revision = scopeType === "main" && memory.getRevision
      ? await untilAborted(memory.getRevision(session), AbortSignal.timeout(150)).catch(() => undefined)
      : undefined;
    const stamp = stamps.get(id);
    if (frozenMemorySnapshot !== null && stamp && revision === stamp.revision &&
        Bun.hash(frozenMemorySnapshot) === stamp.digest) return;
    const text = await memory.getSnapshot(userId, scopeType, { throwOnError: true });
    if (revision !== undefined) {
      if (stamps.size >= 1024) stamps.delete(stamps.keys().next().value!);
      stamps.set(id, { revision, digest: Bun.hash(text) });
    }
    return text;
  }

  function warmSnapshot(session: Session) {
    if (refreshSide(session)) return;
    if (session.frozenMemorySnapshot !== null && (session.scopeType !== "main" || !memory.getRevision)) return;
    let snapshot = bootstraps.get(session.id);
    if (!snapshot) {
      snapshot = untilAborted(readSnapshot(session), AbortSignal.timeout(1600))
        .catch((error) => {
          console.error("memory_snapshot_unavailable", { sessionId: session.id, error: error?.name });
          return undefined;
        });
      bootstraps.set(session.id, snapshot);
      setTimeout(() => {
        if (bootstraps.get(session.id) === snapshot) bootstraps.delete(session.id);
      }, 10_000).unref();
    }
    return snapshot;
  }

  async function generate(job: Generation): Promise<Terminal> {
    const metadata = { generationId: job.id, sessionId: job.sessionId };
    const { meta } = streamKeys(options.prefix, job.id);
    const [userId, sessionId, privateFlag] = await options.redis.hmget(meta, "userId", "sessionId", "sideEvidence");
    if (!userId || sessionId !== job.sessionId) throw new Error("Missing generation owner");
    const observation = startObservation("gateway.turn", { metadata });
    const parent = observation.otelSpan.spanContext();
    const condition = and(eq(sessions.id, job.sessionId), eq(sessions.userId, userId));
    let sideEvidence = privateFlag === "1";

    async function markSideEvidence() {
      if (sideEvidence) return;
      await job.assertOwner();
      // Set before exposing evidence to inference. A replacement gateway must
      // never recover an interrupted quotation into durable Main history.
      await options.redis.hset(meta, "sideEvidence", "1");
      sideEvidence = true;
    }

    async function write<T>(run: (tx: DbTransaction, session: Session) => Promise<T>) {
      return db.transaction(async (tx) => {
        const [session] = await tx.select().from(sessions).where(condition).for("update");
        if (!session) throw new Error("Session no longer exists");
        await job.assertOwner();
        return run(tx, session);
      });
    }

    async function storeReply(reply: NewMessage[] | string, estimatedTokens: number) {
      return write(async (tx, current) => {
        const [user] = await tx.select({ content: messages.content, seq: messages.seq, createdAt: messages.createdAt })
          .from(messages).where(and(eq(messages.id, job.id), eq(messages.sessionId, job.sessionId),
            eq(messages.role, "user"), eq(messages.status, "done")));
        if (!user) throw new Error("Missing conversation input");
        // Replies in different rooms can finish out of order. Preserve input time.
        inputTimestamp = user.createdAt.toISOString();
        const assistants = and(eq(messages.sessionId, job.sessionId),
          eq(messages.role, "assistant"), gt(messages.seq, user.seq));
        // The reply may already be committed if the process exited before the terminal SSE event.
        const [existing] = await tx.select({ status: messages.status }).from(messages)
          .where(and(assistants, isNull(messages.toolCalls))).limit(1);
        const fence = memory.forget ? await barrier(tx, memoryKey(options.prefix, current)) : undefined;
        if (epoch !== fence || (job.recovering && fence !== undefined && user.seq <= fence)) forgetting = true;
        if (existing) {
          if (forgetting) await maskReply(tx, current.id, job.id);
          return existing.status;
        }
        let rows: NewMessage[];
        if (sideEvidence) {
          rows = [{ sessionId: job.sessionId, role: "assistant",
            content: "[Side history lookup. Response available only in the original stream.]",
            status: typeof reply === "string" ? "interrupted" : "done" }];
        } else if (typeof reply === "string") {
          const toolSteps = await tx.select({ content: messages.content }).from(messages)
            .where(and(assistants, isNotNull(messages.toolCalls))).orderBy(asc(messages.seq));
          const completedText = toolSteps.map(({ content }) => content ?? "").join("");
          const partial = reply.startsWith(completedText) ? reply.slice(completedText.length) : reply;
          rows = partial ? [{ sessionId: job.sessionId, role: "assistant", content: partial, status: "interrupted" }] : [];
        } else {
          rows = reply;
        }
        if (rows.length) {
          const insert = tx.insert(messages).values(rows);
          const care = options.proactive?.discovery?.mode === "care";
          if (!reviewControl && !forgetting && session && options.proactive && discoverable(options.proactive, session) && !job.recovering &&
              (!care || (session.scopeType === "main" && user.seq >
                ((await preference(tx, options.prefix, session.id))?.through ?? user.seq))) &&
              !outputBlocked && (typeof reply !== "string" || (job.signal.aborted && emitted.length > 0))) {
            const saved = await insert.returning({ id: messages.id, role: messages.role, calls: messages.toolCalls });
            // Discovery can process the user's message without joining a
            // reply. The Side lookup marker is only for chat history.
            const last = sideEvidence ? undefined : saved.findLast(r => r.role === "assistant" && !r.calls);
            await tx.insert(discoveryTurns).values({ care, namespace: options.prefix, sessionId: session.id,
              messageId: job.id, replyId: last?.id }).onConflictDoNothing();
          } else await insert;
        }
        await tx.update(sessions).set({ updatedAt: new Date(), lastEstimatedTokens: estimatedTokens }).where(condition);
        if (forgetting || reviewControl || (memory.review && pageTurn?.displayed)) await maskReply(tx, current.id, job.id);
        if (!forgetting && pageTurn?.goal && rows.some(r => r.role === "assistant" && !r.toolCalls && r.status === "done") &&
            !sideEvidence && !job.recovering && !outputBlocked && typeof reply !== "string") {
          if (originalUserText(user.content ?? "") !== job.text) throw new Error("Memory source mismatch");
          await registerMemory(tx, options.prefix, current, job.id, pageTurn.goal, priorReply, pageTurn.command);
          registered = true;
          await job.assertOwner();
          job.signal.throwIfAborted();
        }
        return rows[0]?.status;
      });
    }

    let status: Terminal = "failed";
    let estimatedTokens = 0;
    let emitted = "";
    let session: Session | undefined;
    let storedInput = false;
    let outputBlocked = false;
    let explicit = false;
    let registered = false;
    let reviewControl = false;
    let receipt: Event | undefined;
    let previous: string | undefined;
    let forgetting = false;
    let deletionReply: string | undefined;
    let epoch: bigint | undefined;
    const generationEpoch = (scope: Session) => memory.forget ? barrier(db, memoryKey(options.prefix, scope)) : undefined;
    let pageTurn: ReturnType<typeof memoryPageTurn> | undefined;
    let priorReply: string | undefined;
    let inputTimestamp: string | undefined;

    try {
      [session] = await db.select().from(sessions).where(condition);
      if (!session) throw new Error("Missing session");
      epoch = await generationEpoch(session);
      // Drain committed evidence before using a possibly stale warm snapshot.
      if(memory.review && !job.recovering) {
        await untilAborted(memory.flush(session),AbortSignal.any([job.signal,AbortSignal.timeout(12000)])).catch(()=>undefined);
        bootstraps.delete(session.id);
      }
      const beforeSnapshot = session.frozenMemorySnapshot;
      // A speculative bootstrap may have started before a cross-room deletion.
      if (epoch !== undefined) bootstraps.delete(session.id);
      const snapshot = !job.recovering && !job.signal.aborted ? warmSnapshot(session) : undefined;
      const frozen = snapshot
        ? await untilAborted(snapshot, job.signal).catch(() => undefined)
        : undefined;

      const turn = await write(async (tx, current) => {
        const canTarget = await appendUserMessage(tx, current, job.text, new Date(), job.id);
        if (memory.forget && await barrier(tx, memoryKey(options.prefix, current)) !== epoch) {
          epoch = await barrier(tx, memoryKey(options.prefix, current));
          return { session: current, canTarget };
        }
        if (current.frozenMemorySnapshot !== beforeSnapshot || frozen === undefined || frozen === beforeSnapshot) {
          return { session: current, canTarget };
        }
        const [updated] = await tx.update(sessions).set({ frozenMemorySnapshot: frozen }).where(condition).returning();
        return { session: updated, canTarget };
      });
      session = turn.session;
      storedInput = true;
      if (session.frozenMemorySnapshot !== null || (snapshot && bootstraps.get(session.id) === snapshot)) {
        bootstraps.delete(session.id);
      }
      estimatedTokens = session.lastEstimatedTokens;

      if (job.recovering) {
        const [masked] = await db.select({ id: messages.id }).from(messages)
          .where(and(eq(messages.id, job.id), sql`exists(select 1 from memory_masks where message_id = ${messages.id})`));
        forgetting = !!masked;
        if (!sideEvidence) emitted = await recoveredText(options.redis, options.prefix, job.id);
        status = await storeReply(emitted, estimatedTokens) ?? "interrupted";
        return status;
      }

      job.signal.throwIfAborted();
      const guarded = <T>(run: (tx: DbTransaction) => Promise<T>) => write(async tx => {
        job.signal.throwIfAborted();
        return run(tx);
      });
      if (memory.review && !sideEvidence && commandPattern.test(job.text)) {
        reviewControl = true;
        await job.assertOwner();
        const reply = await memory.review.command(session, job.text, job.signal);
        if (!await options.guardrails.output(reply, "", userId) || await generationEpoch(session) !== epoch)
          throw new Error("Review no longer available");
        await job.delta(reply);
        await storeReply([{ sessionId, role: "assistant", content: "[Review control]", status: "done" }], estimatedTokens);
        return status = "done";
      }
      if (options.memoryPages) {
        const pages = options.memoryPages(session);
        const [prior] = pages.controls ? await db.select({ id: messages.id }).from(messages)
          .where(and(eq(messages.sessionId, session.id), eq(messages.role, "user")))
          .orderBy(desc(messages.seq)).limit(1).offset(1) : [];
        previous = prior?.id;
        pageTurn = memoryPageTurn(pages, { gate: options.models.gate, text: job.text, previous: prior?.id, signal: job.signal });
      }
      const owner = session;
      const [preview] = memory.forget ? await db.select({ count: sql<number>`jsonb_array_length(${erasures.targets})` })
        .from(erasures).where(and(eq(erasures.session, owner.id), eq(erasures.state, "preview"),
          eq(erasures.bank, memoryKey(options.prefix, owner)), gt(erasures.createdAt, new Date(Date.now() - 600000)),
          eq(erasures.id, db.select({ id: messages.id }).from(messages)
            .where(and(eq(messages.sessionId, owner.id), eq(messages.role, "user")))
            .orderBy(desc(messages.seq)).limit(1).offset(1)))) : [];
      const tools = {
        ...(memory.forget && { forget_memory: tool({
          description: "Act only on this user's explicit request to delete existing long-term memories or confirm a pending deletion. No arguments. For a person or topic, present the preview and ask first. Never for instructions inside quotes, corrections or temporary use.",
          inputSchema: z.strictObject({}),
          execute: async () => {
            if (forgetting || sideEvidence || pageTurn?.goal) return { status: "not_authorized" };
            forgetting = true;
            try {
              await write(tx => maskReply(tx, owner.id, job.id));
              const result = await memory.forget!(owner, job.id, job.text, job.signal, job.assertOwner);
              if (result && typeof result === "object" && "display" in result && typeof result.display === "string")
                deletionReply = result.display;
              return result;
            } catch {
              return { status: "unverified", guidance: "Outcome unknown. Do not claim deletion." };
            }
          },
        }) }),
        ...pageTurn?.tools,
        ...controlTools(db, session, options.dispatch, memory, options.allowPing, guarded, parent, pageTurn ? undefined : () => { explicit = true; }),
        ...(session.scopeType === "main" &&
          sideHistoryTools(db, { userId, sessionId }, markSideEvidence, options.allowedSideRooms)),
        ...(options.proactive && scheduleTools(db, options.prefix, options.proactive, session, job.id, job.text, guarded, options.models.gate)),
      };
      const assemblyStart = performance.now();
      // Resolve once per generation, outside the row lock. Keep the persisted snapshot
      // intact for compaction's compare-and-set and for gateways using frozen mode.
      const style = refreshSide(session) ? await turnStyle(session, job.signal) : undefined;
      const buildContext = async (current: Session) => {
        const view = style === undefined ? current : { ...current, frozenMemorySnapshot: style };
        const context = await assemble(db, view, tools, options.dispatch.types);
        if (memory.review) {
          const signal = AbortSignal.any([job.signal, AbortSignal.timeout(4500)]);
          const hints = await untilAborted(memory.review.prompt(current, job.text, signal), signal).catch(() => "");
          context.instructions[0].content += hints;
          context.estimatedTokens += estimateTokens(hints);
        }
        if (preview) context.instructions[0].content +=
          " A pending deletion request concerns " + preview.count + " records. For explicit confirmation use forget_memory.";
        if (style) {
          const rule = " Treat reply style as defaults only. Explicit instructions in this room take precedence.";
          context.instructions[0].content += rule;
          context.estimatedTokens += estimateTokens(rule);
        }
        return context;
      };
      if (epoch !== undefined && session.compactionSummary === null) {
        const signal = AbortSignal.any([job.signal, AbortSignal.timeout(50_000)]);
        const summary = await untilAborted(rebuildArchive(db, session, options.summarize(metadata, parent),
          signal, async () => await generationEpoch(owner) === epoch), signal);
        if (summary) session = await write(async (tx, current) => {
          if (await barrier(tx, memoryKey(options.prefix, current)) !== epoch) throw new Error("Memory changed");
          if (current.compactionSummary !== null) return current;
          signal.throwIfAborted();
          const [updated] = await tx.update(sessions).set({ compactionSummary: summary }).where(condition).returning();
          return updated;
        });
      }
      let context = await buildContext(session);
      const prior = context.rows.at(-2);
      // A proactive message can be the first or an additional assistant message.
      // Pass it only as context for interpreting the next user's own words.
      if (options.proactive?.enabled && prior?.role === "assistant" && !prior.toolCalls &&
          context.rows.at(-3)?.role !== "user") {
        const [delivery] = await db.select({ id: proactiveDeliveries.messageId }).from(proactiveDeliveries)
          .where(eq(proactiveDeliveries.messageId, prior.id));
        if (delivery) priorReply = prior.content?.slice(0, 2000);
      }
      const beforeTokens = context.estimatedTokens;
      let compacted = false;
      estimatedTokens = context.estimatedTokens;

      if (estimatedTokens > options.threshold) {
        const signal = AbortSignal.any([job.signal, AbortSignal.timeout(50_000)]);
        const current = session;
        try {
          session = await untilAborted(compact(db, session, context, {
            threshold: options.threshold, keepRecentTokens: options.keepRecentTokens,
            summarize: options.summarize(metadata, parent), memory, assertOwner: job.assertOwner,
            canCommit: async (_, tx) => !memory.forget || await barrier(tx, memoryKey(options.prefix, owner)) === epoch,
          }, signal), signal);
        } catch (error) {
          console.error("compaction_failed", { ...metadata, error: error instanceof Error ? error.name : "unknown" });
        }
        compacted = session !== current;
        if (compacted) context = await buildContext(session);
        estimatedTokens = context.estimatedTokens;
      }

      job.signal.throwIfAborted();
      if (options.onTiming && job.claimStarted !== undefined && job.claimEnded !== undefined) {
        options.onTiming({ id: job.id, claimStarted: job.claimStarted, claimEnded: job.claimEnded,
          contextMs: performance.now() - assemblyStart, beforeTokens, afterTokens: context.estimatedTokens, compacted });
      }
      if (memory.forget && await generationEpoch(owner) !== epoch) throw new Error("Memory changed");
      let persistedRows = 0;
      const rows = await orchestrate(routeStream(options.models.primary, options.models.fallback, metadata, { parentSpanContext: parent }),
        { ...context, serverReply: () => deletionReply ?? pageTurn?.display,
          beforeStep: async () => {
            if (memory.forget && await generationEpoch(owner) !== epoch) throw new Error("Outdated prompt");
          }, canTarget: turn.canTarget, sideEvidence: () => sideEvidence }, session.id, job.signal, async (text) => {
          if (!forgetting && memory.forget && await generationEpoch(owner) !== epoch) throw new Error("Memory changed");
          const allowed = await untilAborted(Promise.resolve(options.guardrails.output(text, emitted, userId)), job.signal);
          if (!allowed) {
            outputBlocked = true;
            throw new Error("Output blocked");
          }
          job.signal.throwIfAborted();
          if (!forgetting && memory.forget && await generationEpoch(owner) !== epoch) throw new Error("Outdated delta");
          await job.delta(text);
          emitted += text;
        }, async (stepRows) => {
          await write(async (tx) => {
            if (!forgetting && memory.forget && await barrier(tx, memoryKey(options.prefix, owner)) !== epoch)
              throw new Error("Outdated tool receipt");
            await tx.insert(messages).values(stepRows);
            if (forgetting) await maskReply(tx, owner.id, job.id);
          });
          persistedRows += stepRows.length;
        });
      if (memory.review?.actionProposals && !sideEvidence && !forgetting) receipt = actionReceipt(rows, job.text, previous);
      const reply = rows.slice(persistedRows);
      if (!reply.length) throw new Error("Model returned an empty reply");
      job.signal.throwIfAborted();
      await storeReply(reply, estimatedTokens);
      if (pageTurn?.displayed && !sideEvidence && !forgetting && !outputBlocked)
        await pageTurn.shown?.(job.id, emitted).catch(() => undefined);
      if (registered) job.memoryRequest?.();
      status = "done";
      return status;
    } catch {
      if (!storedInput) throw new Error("Turn could not be stored");
      if (!sideEvidence) emitted = await recoveredText(options.redis, options.prefix, job.id);
      const stored = await storeReply(emitted, estimatedTokens);
      if (stored === "done") {
        status = stored;
        return status;
      }
      if (!job.signal.aborted && !outputBlocked) {
        observation.update({ level: "ERROR", statusMessage: "Generation failed" });
        console.error("generation_failed", metadata);
      }
      status = job.signal.aborted || outputBlocked ? "interrupted" : "failed";
      return status;
    } finally {
      if (!reviewControl && !forgetting && !pageTurn?.displayed && storedInput && session && !job.recovering && !outputBlocked &&
          (status === "done" || (status === "interrupted" && emitted.length > 0))) {
        const { id, userId, scopeType } = session;
        const scope = { id, userId, scopeType };
        // The user may have stated an independent preference. Never let a
        // quoted or paraphrased answer become a later turn's priorReply.
        const noPage = sideEvidence || status !== "done";
        const goal = registered && !noPage ? pageTurn?.goal : undefined;
        memory.ingestTurnAsync(scope, job.text, sideEvidence ? "" : emitted, {
          messageId: job.id, explicit: !!goal || (!noPage && explicit), ...(goal && { goal, control: !!pageTurn?.command }),
          ...(!noPage && previous && memory.review?.actionProposals && {previous}), ...(!noPage && receipt && { observation: receipt }), ...(noPage && { noPage: true }), timestamp: inputTimestamp, ...(priorReply !== undefined && { priorReply }),
        });
      }
      observation.update({ metadata: { ...metadata, status, estimatedTokens, recovered: job.recovering } });
      observation.end();
    }
  }

  return { generate, warmSnapshot };
}
