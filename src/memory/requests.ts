import type { Command } from "./pages/suggestions";
import { memoryVisible } from "../db/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { originalUserText } from "../context/untrusted";
import type { Database, DbTransaction } from "../db";
import { asyncTasks, messages, sessions } from "../db/schema";
import { finishTask, memoryTask } from "../db/tasks";
import { memoryGoal, type MemoryGoal, type MemoryProvider, type MemorySession } from "./interface";
import { memoryKey } from "./scope";
import type { Work } from "./pages/organizer";

// The task id is the gateway's user-message PK. Never derive authority from
// a model receipt or a recovered assistant reply. No duplicate transcript.
export async function registerMemory(tx: DbTransaction, prefix: string, session: MemorySession,
  id: string, goal: MemoryGoal, priorReply?: string, command?: Command) {
  await tx.insert(asyncTasks).values({ id, userId: session.userId, sourceSessionId: session.id,
    title: goal === "remember" ? "记忆请求" : "整理长期笔记", taskType: memoryTask,
    status: "running", payload: { prefix, goal, priorReply, command }, resultSummary: "已受理，等待处理。" });
}

function pending(prefix: string) {
  return and(eq(asyncTasks.taskType, memoryTask), eq(asyncTasks.status, "running"),
    sql`${asyncTasks.payload}->>'prefix' = ${prefix}`);
}

function sources(db: Database) {
  return db.select({ task: asyncTasks, scopeType: sessions.scopeType,
    content: messages.content, createdAt: messages.createdAt }).from(asyncTasks)
    .innerJoin(sessions, and(eq(asyncTasks.sourceSessionId, sessions.id), eq(asyncTasks.userId, sessions.userId)))
    .innerJoin(messages, and(memoryVisible, eq(messages.id, asyncTasks.id), eq(messages.sessionId, sessions.id),
      eq(messages.role, "user"), eq(messages.status, "done")));
}

// Redis append is idempotent. Rotate stale registrations so that one
// unavailable account cannot starve the next one.
export async function recoverRequests(db: Database, prefix: string, ingest: MemoryProvider["ingestTurnAsync"]) {
  const rows = await sources(db).where(and(pending(prefix),
    sql`${asyncTasks.updatedAt} < now() - interval '15 seconds'`))
    .orderBy(asc(asyncTasks.updatedAt)).limit(32);
  for (const { task, scopeType, content, createdAt } of rows) {
    const { id, payload, userId, sourceSessionId } = task;
    const goal = memoryGoal.parse(payload.goal);
    await db.update(asyncTasks).set({ updatedAt: new Date() }).where(and(pending(prefix), eq(asyncTasks.id, id)));
    ingest({ userId, id: sourceSessionId, scopeType }, originalUserText(content ?? ""), "", {
      messageId: id, explicit: true, goal, control: !!payload.command, timestamp: createdAt.toISOString(),
      ...(typeof payload.priorReply === "string" && { priorReply: payload.priorReply }),
    });
  }
}

export async function receipt(db: Database, prefix: string, bank: string, job: Work) {
  const [row] = await sources(db).where(and(pending(prefix), eq(asyncTasks.id, job.id)));
  if (!row) return;
  const { task, scopeType, content } = row;
  if (task.sourceSessionId !== job.sessionId || task.payload.goal !== job.goal ||
      originalUserText(content ?? "").slice(0, 8000) !== job.user ||
      memoryKey(prefix, { id: job.sessionId, userId: task.userId, scopeType }) !== bank) {
    throw new Error("Memory authorization mismatch");
  }
  if (!!task.payload.command !== !!job.control) throw new Error("Page control mismatch");
  if (job.control) job.command = task.payload.command as Command;
  return async (summary: string, terminal: boolean) => {
    const resultSummary = summary.slice(0, 500);
    await db.transaction(async tx => {
      const [updated] = await tx.update(asyncTasks).set({ resultSummary, updatedAt: new Date(),
        payload: { ...task.payload, documents: job.documents, page: job.target?.pageId,
          operation: job.operation, outcome: job.outcome } })
        .where(and(pending(prefix), eq(asyncTasks.id, task.id))).returning({ id: asyncTasks.id });
      if (updated && terminal) await finishTask(tx, task, job.outcome === "failed"
        ? { status: "failed", errorMessage: resultSummary } : { status: "completed", resultSummary });
    });
  };
}
