import { noEvidence, publicMemory, recallForModel } from "../memory/evidence";
import { startObservation } from "@langfuse/tracing";
import { and, eq, isNull } from "drizzle-orm";
import { tool } from "ai";
import { z } from "zod";
import { untrusted } from "../context/untrusted";
import type { Database, DbTransaction } from "../db";
import { asyncTasks } from "../db/schema";
import type { ScopeType, Session, TaskPayload } from "../db/schema";
import { finishTask } from "../db/tasks";
import { untilAborted } from "../llm/abort";
import type { MemoryProvider } from "../memory/interface";
import type { TraceParent } from "../llm/telemetry";
import { taskPayloadHints, type TaskRegistry } from "../workers/registry";

export interface TaskDispatch {
  handlers?: TaskRegistry;
  types: readonly string[];
  enqueue(taskId: string, trace?: TraceParent): Promise<void>;
  notify(userId: string): Promise<void>;
  validate(taskType: string, payload: TaskPayload, scope: ScopeType): boolean;
}

const taskId = z.uuid();
const targetQuote = z.string().trim().min(2).max(160).optional()
  .describe("With multiple active tasks, copy the selected OLD task's targetQuote from the latest ledger. It must occur verbatim in both the user request and that title. If ambiguous, ask without calling.");
const payload = z.record(z.string(), z.json()).refine(
  (value) => Buffer.byteLength(JSON.stringify(value)) <= 8192, "Task payload cannot exceed 8 KiB",
);

export function controlTools(
  db: Database,
  owner: Session,
  dispatch: TaskDispatch,
  memory: Pick<MemoryProvider, "recall">,
  allowPing = false,
  write = <T>(run: (tx: DbTransaction) => Promise<T>) => db.transaction(run),
  parentSpanContext?: TraceParent,
  prioritizeMemory?: () => void,
) {
  const access = (id: string) => and(
    isNull(asyncTasks.followUpId), eq(asyncTasks.id, id), eq(asyncTasks.userId, owner.userId), eq(asyncTasks.sourceSessionId, owner.id),
  );
  const remaining = { read: 2, write: 2 };
  let lookups = 0;
  function reserve(signal?: AbortSignal, kind: keyof typeof remaining = "read") {
    signal?.throwIfAborted();
    if (remaining[kind] <= 0) return false;
    remaining[kind]--;
    return true;
  }

  return {
    ...(prioritizeMemory && {
      remember_memory: tool({
        description: "Required when the user explicitly asks to remember information for later. No arguments. Schedules the original turn after output checks. Confirm intent only, never completed storage.",
        inputSchema: z.strictObject({}),
        async execute(_input, { abortSignal }) {
          if (!reserve(abortSignal, "write")) return { status: "tool_budget_exceeded" };
          prioritizeMemory();
          return { status: "pending_after_turn", saved: false, guidance: "The request was received, storage is unconfirmed. Express the intended future behavior in the future tense only. Skip acknowledgments of remembering, noting, recording or saving. Answer any additional request." };
        },
      }),
    }),
    recall_memory: tool({
      description: "Search " + (owner.scopeType === "side" ? "this room's own records" : "this user's private main records") +
        " beyond visible context. Check the conversation, frozen memory and summary first. For missing prior information or an explicit lookup action only. A question about a known fact needs no lookup. A requested search requires a new call.",
      inputSchema: z.object({ query: z.string().trim().min(1).max(500)
        .describe("What to look up, including distinguishing details, requested attribute and time or version if specified."),
        includeHistory: z.boolean().optional().describe("Only for explicitly superseded values or changes over time. Omit for ordinary recall of previously shared facts.") }),
      async execute({ query, includeHistory }, { abortSignal }) {
        if (!reserve(abortSignal)) return { status: "tool_budget_exceeded" };
        let text: string;
        try {
          text = publicMemory(await memory.recall(owner, query, includeHistory, ++lookups > 1));
        } catch {
          abortSignal?.throwIfAborted();
          return noEvidence;
        }
        abortSignal?.throwIfAborted();
        return text ? untrusted(text) : noEvidence;
      },
      toModelOutput: ({ output }) => ({ type: "json", value: recallForModel(output) }),
    }),
    dispatch_async_task: tool({
      description: "Queue background work or atomically replace it using replaceTaskId. For immediate work with a local skill use load_skill instead. " +
        "Preserve all requirements using only the declared payload fields for the chosen taskType:\n" +
        taskPayloadHints(dispatch.types, owner.scopeType, dispatch.handlers),
      inputSchema: z.strictObject({
        taskType: z.enum([...dispatch.types]), title: z.string().trim().min(1).max(160), payload,
        replaceTaskId: taskId.optional().describe("Existing task to replace. Omit for a new task."),
        targetQuote,
      }),
      async execute({ replaceTaskId, targetQuote: _quote, ...input }, { abortSignal }) {
        if (!reserve(abortSignal, "write")) return { status: "tool_budget_exceeded" };
        if (!dispatch.types.includes(input.taskType) || !dispatch.validate(input.taskType, input.payload, owner.scopeType)) {
          return { status: "invalid_task" };
        }
        const source = { userId: owner.userId, sourceSessionId: owner.id };
        const id = await write(async tx => {
          // finishTask locks the old row and records its inbox event. Both roll back if insertion fails.
          if (replaceTaskId && !await finishTask(tx, { id: replaceTaskId, ...source }, { status: "cancelled" })) {
            return null;
          }
          const [created] = await tx.insert(asyncTasks).values({ ...input, ...source }).returning({ id: asyncTasks.id });
          abortSignal?.throwIfAborted();
          return created.id;
        });
        if (!id) return { status: "not_cancellable" };
        if (replaceTaskId) void dispatch.notify(owner.userId).catch(() => console.error("task_signal_failed", { taskId: replaceTaskId }));
        const metadata = { taskId: id, sessionId: owner.id };
        const span = startObservation("task.dispatch", { metadata }, { asType: "tool", parentSpanContext });
        try {
          const { traceId, spanId, traceFlags } = span.otelSpan.spanContext();
          await untilAborted(dispatch.enqueue(id, { traceId, spanId, traceFlags }), AbortSignal.timeout(250));
        } catch {
          span.update({ level: "WARNING", statusMessage: "Enqueue deferred" });
          console.error("task_enqueue_deferred", metadata);
        } finally {
          span.end();
        }
        return { taskId: id, status: "pending" as const, ...(replaceTaskId && { replacedTaskId: replaceTaskId }) };
      },
    }),
    get_task_status: tool({
      description: "Get the status and optional summary of a task from this conversation.",
      inputSchema: z.object({ taskId }),
      async execute(input, { abortSignal }) {
        if (!reserve(abortSignal)) return { status: "tool_budget_exceeded" };
        const [row] = await db.select({ status: asyncTasks.status, resultSummary: asyncTasks.resultSummary })
          .from(asyncTasks).where(access(input.taskId));
        return row
          ? { status: row.status, resultSummary: row.resultSummary === null ? null : untrusted(row.resultSummary) }
          : { status: "not_found", resultSummary: null };
      },
    }),
    cancel_async_task: tool({
      description: "Stop a task without replacement. To change or replace it use dispatch_async_task with replaceTaskId instead.",
      inputSchema: z.object({ taskId, targetQuote }),
      async execute(input, { abortSignal }) {
        if (!reserve(abortSignal, "write")) return { status: "tool_budget_exceeded" };
        const cancelled = await write((tx) => finishTask(tx, {
          id: input.taskId, userId: owner.userId, sourceSessionId: owner.id,
        }, { status: "cancelled" }));
        if (cancelled) void dispatch.notify(owner.userId).catch(() => console.error("task_signal_failed", { taskId: input.taskId }));
        return { status: cancelled ? "cancelled" : "not_cancellable" };
      },
    }),
    ...(allowPing && {
      quick_ping: tool({
        description: "Check that the test tool is responsive.",
        inputSchema: z.object({}),
        execute: (_input, { abortSignal }) => reserve(abortSignal) ? "pong" : "tool_budget_exceeded",
      }),
    }),
  };
}
