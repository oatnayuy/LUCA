import type { Database } from "../db";
import type { taskQueue } from "./queue";

export function startWorkerCron(db: Database, tasks: ReturnType<typeof taskQueue>, nightly?: () => Promise<void>) {
  const reconcile = async () => {
    try {
      await tasks.reconcile(db);
    } catch {
      console.error("task_reconcile_failed");
    }
  };
  void reconcile();
  const queueCheck = Bun.cron("* * * * *", reconcile);
  const maintenance = nightly && Bun.cron("0 3 * * *", async () => {
    try {
      await nightly();
    } catch {
      console.error("nightly_maintenance_failed");
    }
  });
  return () => {
    queueCheck.stop();
    if (maintenance) maintenance.stop();
  };
}
