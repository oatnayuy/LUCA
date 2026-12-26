import { and, eq, ne, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { Database, DbTransaction } from ".";
import { asyncTasks, followUps, inboxEvents } from "./schema";

// BullMQ locks belong to one queue. The database claim is shared across queues.
export const memoryTask = "internal_memory";
export const taskLeaseMs = 90_000;
export function claimableTask() {
  return and(ne(asyncTasks.taskType, memoryTask), or(eq(asyncTasks.status, "pending"), and(eq(asyncTasks.status, "running"),
    lt(asyncTasks.updatedAt, sql`now() - ${taskLeaseMs} * interval '1 millisecond'`))));
}

type Outcome =
  | { status: "completed"; resultSummary: string }
  | { status: "failed"; errorMessage: string }
  | { status: "cancelled" };

export async function finishTask(
  db: Database | DbTransaction,
  task: { id: string; userId: string; sourceSessionId: string; followUpId?: string | null },
  outcome: Outcome,
  claimedAt?: Date,
) {
  return db.transaction(async (tx) => {
    const [updated] = await tx.update(asyncTasks).set({ ...outcome, updatedAt: new Date() })
      .where(and(
        eq(asyncTasks.id, task.id),
        outcome.status === "cancelled" ? ne(asyncTasks.taskType, memoryTask) : undefined,
        claimedAt && eq(asyncTasks.updatedAt, claimedAt),
        task.followUpId ? eq(asyncTasks.followUpId, task.followUpId) : isNull(asyncTasks.followUpId),
        eq(asyncTasks.userId, task.userId),
        eq(asyncTasks.sourceSessionId, task.sourceSessionId),
        inArray(asyncTasks.status, outcome.status === "cancelled" ? ["pending", "running"] : ["running"]),
      )).returning({ id: asyncTasks.id, followUpId: asyncTasks.followUpId });
    if (!updated) return false;
    // Internal jobs only wake their owner. A cancelled or revised follow-up stays closed.
    if (updated.followUpId) {
      await tx.update(followUps).set({ state: "ready", nextAt: new Date(), updatedAt: new Date(),
        revision: sql`${followUps.revision} + 1` }).where(and(eq(followUps.id, updated.followUpId),
        eq(followUps.sessionId, task.sourceSessionId), eq(followUps.taskId, task.id), eq(followUps.state, "waiting")));
      return true;
    }
    await tx.insert(inboxEvents).values({ userId: task.userId, taskId: task.id });
    return true;
  });
}
