import { and, eq, inArray } from "drizzle-orm";
import type { Database, DbTransaction } from ".";
import { asyncTasks, inboxEvents } from "./schema";

type Outcome =
  | { status: "completed"; resultSummary: string }
  | { status: "failed"; errorMessage: string }
  | { status: "cancelled" };

export async function finishTask(
  db: Database | DbTransaction,
  task: { id: string; userId: string; sourceSessionId: string },
  outcome: Outcome,
) {
  return db.transaction(async (tx) => {
    const [updated] = await tx.update(asyncTasks).set({ ...outcome, updatedAt: new Date() })
      .where(and(
        eq(asyncTasks.id, task.id),
        eq(asyncTasks.userId, task.userId),
        eq(asyncTasks.sourceSessionId, task.sourceSessionId),
        inArray(asyncTasks.status, outcome.status === "cancelled" ? ["pending", "running"] : ["running"]),
      )).returning({ id: asyncTasks.id });
    if (!updated) return false;
    await tx.insert(inboxEvents).values({ userId: task.userId, taskId: task.id });
    return true;
  });
}
