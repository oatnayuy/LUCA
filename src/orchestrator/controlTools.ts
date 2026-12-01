import { startObservation } from "@langfuse/tracing";
import { and, eq } from "drizzle-orm";
import { tool } from "ai";
import { z } from "zod";
import { untrusted } from "../context/untrusted";
import type { Database, DbTransaction } from "../db";
import { asyncTasks } from "../db/schema";
import type { Session, TaskPayload } from "../db/schema";
import { finishTask } from "../db/tasks";
import { untilAborted } from "../llm/abort";
import type { MemoryProvider } from "../memory/interface";
import type { TraceParent } from "../llm/telemetry";

export interface TaskDispatch {
  types: readonly string[];
  enqueue(taskId: string, trace?: TraceParent): Promise<void>;
  notify(userId: string): Promise<void>;
  validate(taskType: string, payload: TaskPayload): boolean;
}

const taskId = z.uuid();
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
) {
  const access = (id: string) => and(
    eq(asyncTasks.id, id), eq(asyncTasks.userId, owner.userId), eq(asyncTasks.sourceSessionId, owner.id),
  );
  let callsLeft = 2;
  function reserve(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (callsLeft <= 0) return false;
    callsLeft--;
    return true;
  }

  return {
    recall_memory: tool({
      description: "Search long-term memory available to this conversation for relevant history.",
      inputSchema: z.object({ query: z.string().trim().min(1).max(500) }),
      async execute({ query }, { abortSignal }) {
        if (!reserve(abortSignal)) return { status: "tool_budget_exceeded" };
        return untrusted(await memory.recall(owner, query));
      },
    }),
    dispatch_async_task: tool({
      description: "Queue long-running work. Available task types: " + dispatch.types.join(", "),
      inputSchema: z.object({ taskType: z.string().max(100), title: z.string().trim().min(1).max(160), payload }),
      async execute(input, { abortSignal }) {
        if (!reserve(abortSignal)) return { status: "tool_budget_exceeded" };
        if (!dispatch.validate(input.taskType, input.payload)) return { status: "invalid_task" };
        const [{ id }] = await write((tx) => tx.insert(asyncTasks).values({
          ...input, userId: owner.userId, sourceSessionId: owner.id,
        }).returning({ id: asyncTasks.id }));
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
        return { taskId: id, status: "pending" as const };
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
      description: "Cancel a pending or running task in this conversation.",
      inputSchema: z.object({ taskId }),
      async execute(input, { abortSignal }) {
        if (!reserve(abortSignal)) return { status: "tool_budget_exceeded" };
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
