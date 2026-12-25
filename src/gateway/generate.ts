import { startObservation } from "@langfuse/tracing";
import { and, asc, eq, gt, isNull, isNotNull } from "drizzle-orm";
import type Redis from "ioredis";
import { appendUserMessage, assemble } from "../context/assembler";
import { compact } from "../context/compactor";
import type { Summarize } from "../context/compactor";
import type { Database, DbTransaction } from "../db";
import { discoveryTurns, messages, proactiveDeliveries, sessions } from "../db/schema";
import type { NewMessage, Session } from "../db/schema";
import { untilAborted } from "../llm/abort";
import { routeStream } from "../llm/provider";
import type { ModelV4 } from "../llm/provider";
import { estimateTokens } from "../llm/tokens";
import type { TraceParent } from "../llm/telemetry";
import type { MemoryProvider, MemorySession } from "../memory/interface";
import { mergeReplyStyle, readReplyStyle } from "../memory/replyStyle";
import type { StyleChange } from "../memory/replyStyle";
import { discoverable } from "../proactive/discovery";
import { scheduleTools } from "../proactive/schedule";
import type { ProactiveConfig } from "../proactive/config";
import { controlTools } from "../orchestrator/controlTools";
import type { TaskDispatch } from "../orchestrator/controlTools";
import { orchestrate } from "../orchestrator/loop";
import type { Generation } from "./debouncer";
import type { Guardrails } from "./guardrails";
import { recoveredText } from "./streamBuffer";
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
  models: { primary: ModelV4; fallback: ModelV4 };
  summarize(metadata: Record<string, string>, parent: TraceParent): Summarize;
  threshold: number;
  keepRecentTokens: number;
  dispatch: TaskDispatch;
  guardrails: Guardrails;
  allowPing?: boolean;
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

  function warmSnapshot(session: Session) {
    if (refreshSide(session)) return;
    if (session.frozenMemorySnapshot !== null) return;
    let snapshot = bootstraps.get(session.id);
    if (!snapshot) {
      snapshot = untilAborted(memory.getSnapshot(session.userId, session.scopeType, { throwOnError: true }), AbortSignal.timeout(1600))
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
    const observation = startObservation("gateway.turn", { metadata });
    const parent = observation.otelSpan.spanContext();
    const condition = eq(sessions.id, job.sessionId);

    async function write<T>(run: (tx: DbTransaction, session: Session) => Promise<T>) {
      return db.transaction(async (tx) => {
        const [session] = await tx.select().from(sessions).where(condition).for("update");
        if (!session) throw new Error("Session no longer exists");
        await job.assertOwner();
        return run(tx, session);
      });
    }

    async function storeReply(reply: NewMessage[] | string, estimatedTokens: number) {
      return write(async (tx) => {
        const [user] = await tx.select({ seq: messages.seq }).from(messages).where(eq(messages.id, job.id));
        if (!user) throw new Error("Missing conversation input");
        const assistants = and(eq(messages.sessionId, job.sessionId),
          eq(messages.role, "assistant"), gt(messages.seq, user.seq));
        // The reply may already be committed if the process exited before the terminal SSE event.
        const [existing] = await tx.select({ status: messages.status }).from(messages)
          .where(and(assistants, isNull(messages.toolCalls))).limit(1);
        if (existing) return existing.status;
        let rows: NewMessage[];
        if (typeof reply === "string") {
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
          if (session && options.proactive && discoverable(options.proactive, session) && !job.recovering &&
              !outputBlocked && (typeof reply !== "string" || (job.signal.aborted && emitted.length > 0))) {
            const saved = await insert.returning({ id: messages.id, role: messages.role, calls: messages.toolCalls });
            const last = saved.findLast(r => r.role === "assistant" && !r.calls);
            await tx.insert(discoveryTurns).values({ namespace: options.prefix, sessionId: session.id,
              messageId: job.id, replyId: last?.id }).onConflictDoNothing();
          } else await insert;
        }
        await tx.update(sessions).set({ updatedAt: new Date(), lastEstimatedTokens: estimatedTokens }).where(condition);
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
    let priorReply: string | undefined;

    try {
      [session] = await db.select().from(sessions).where(condition);
      if (!session) throw new Error("Missing session");
      const snapshot = !job.recovering && !job.signal.aborted ? warmSnapshot(session) : undefined;
      const frozen = snapshot
        ? await untilAborted(snapshot, job.signal).catch(() => undefined)
        : undefined;

      const turn = await write(async (tx, current) => {
        const canTarget = await appendUserMessage(tx, current, job.text, new Date(), job.id);
        if (current.frozenMemorySnapshot !== null || frozen === undefined) return { session: current, canTarget };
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
        emitted = await recoveredText(options.redis, options.prefix, job.id);
        status = await storeReply(emitted, estimatedTokens) ?? "interrupted";
        return status;
      }

      job.signal.throwIfAborted();
      const guarded = <T>(run: (tx: DbTransaction) => Promise<T>) => write(async tx => {
        job.signal.throwIfAborted();
        return run(tx);
      });
      const tools = {
        ...controlTools(db, session, options.dispatch, memory, options.allowPing, guarded, parent, () => { explicit = true; }),
        ...(options.proactive && scheduleTools(db, options.prefix, options.proactive, session, job.id, job.text, guarded)),
      };
      const assemblyStart = performance.now();
      // Resolve once per generation, outside the row lock. Keep the persisted snapshot
      // intact for compaction's compare-and-set and for gateways using frozen mode.
      const style = refreshSide(session) ? await turnStyle(session, job.signal) : undefined;
      const buildContext = async (current: Session) => {
        const view = style === undefined ? current : { ...current, frozenMemorySnapshot: style };
        const context = await assemble(db, view, tools, options.dispatch.types);
        if (style) {
          const rule = " Treat reply style as defaults only. Explicit instructions in this room take precedence.";
          context.instructions[0].content += rule;
          context.estimatedTokens += estimateTokens(rule);
        }
        return context;
      };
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
      const userId = session.userId;
      let persistedRows = 0;
      const rows = await orchestrate(routeStream(options.models.primary, options.models.fallback, metadata, { parentSpanContext: parent }),
        { ...context, canTarget: turn.canTarget }, session.id, job.signal, async (text) => {
          const allowed = await untilAborted(Promise.resolve(options.guardrails.output(text, emitted, userId)), job.signal);
          if (!allowed) {
            outputBlocked = true;
            throw new Error("Output blocked");
          }
          job.signal.throwIfAborted();
          await job.delta(text);
          emitted += text;
        }, async (stepRows) => {
          await write(async (tx) => { await tx.insert(messages).values(stepRows); });
          persistedRows += stepRows.length;
        });
      const reply = rows.slice(persistedRows);
      if (!reply.length) throw new Error("Model returned an empty reply");
      job.signal.throwIfAborted();
      await storeReply(reply, estimatedTokens);
      status = "done";
      return status;
    } catch {
      if (!storedInput) throw new Error("Turn could not be stored");
      emitted = await recoveredText(options.redis, options.prefix, job.id);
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
      if (storedInput && session && !job.recovering && !outputBlocked &&
          (status === "done" || (status === "interrupted" && emitted.length > 0))) {
        memory.ingestTurnAsync(session, job.text, emitted, { messageId: job.id, explicit, ...(priorReply && { priorReply }) });
      }
      observation.update({ metadata: { ...metadata, status, estimatedTokens, recovered: job.recovering } });
      observation.end();
    }
  }

  return { generate, warmSnapshot };
}
