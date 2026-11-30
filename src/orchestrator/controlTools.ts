import { and, eq, inArray, sql } from "drizzle-orm";
import { tool } from "ai";
import { z } from "zod";
import { untrusted } from "../context/untrusted";
import type { Database } from "../db";
import { asyncTasks } from "../db/schema";
import type { Session, TaskPayload } from "../db/schema";
import { finishTask } from "../db/tasks";

export interface TaskDispatch {
  types: readonly string[];
  enqueue(taskId: string): Promise<void>;
  notify(userId: string): Promise<void>;
  validate(taskType: string, payload: TaskPayload): boolean;
}

const taskId = z.uuid();
const payload = z.record(z.string(), z.json()).refine(
  (value) => Buffer.byteLength(JSON.stringify(value)) <= 8192, "Task payload cannot exceed 8 KiB",
);

export function controlTools(db: Database, owner: Session, dispatch: TaskDispatch, allowPing = false) {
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
    dispatch_async_task: tool({
      description: "Queue long-running work. Available task types: " + dispatch.types.join(", "),
      inputSchema: z.object({ taskType: z.string().max(100), title: z.string().trim().min(1).max(160), payload }),
      async execute(input, { abortSignal }) {
        if (!reserve(abortSignal)) return { status: "tool_budget_exceeded" };
        if (!dispatch.validate(input.taskType, input.payload)) return { status: "invalid_task" };
        const [{ id }] = await db.insert(asyncTasks).values({
          ...input, userId: owner.userId, sourceSessionId: owner.id,
        }).returning({ id: asyncTasks.id });
        try {
          await dispatch.enqueue(id);
        } catch {
          console.error("task_enqueue_deferred", { taskId: id, sessionId: owner.id });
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
    update_async_task: tool({
      description: "Merge a patch into the payload of a pending or running task in this conversation.",
      inputSchema: z.object({ taskId, patchPayload: payload }),
      async execute(input, { abortSignal }) {
        if (!reserve(abortSignal)) return { status: "tool_budget_exceeded" };
        return db.transaction(async (tx) => {
          const [row] = await tx.select().from(asyncTasks).where(and(
            access(input.taskId), inArray(asyncTasks.status, ["pending", "running"]),
          )).for("update");
          if (!row) return { status: "not_editable" };
          const merged = { ...row.payload, ...input.patchPayload };
          if (!payload.safeParse(merged).success || !dispatch.validate(row.taskType, merged)) return { status: "invalid_task" };
          await tx.update(asyncTasks).set({ payload: merged, updatedAt: sql`now()` }).where(access(input.taskId));
          return { status: row.status };
        });
      },
    }),
    cancel_async_task: tool({
      description: "Cancel a pending or running task in this conversation.",
      inputSchema: z.object({ taskId }),
      async execute(input, { abortSignal }) {
        if (!reserve(abortSignal)) return { status: "tool_budget_exceeded" };
        const cancelled = await finishTask(db, {
          id: input.taskId, userId: owner.userId, sourceSessionId: owner.id,
        }, { status: "cancelled" });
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
