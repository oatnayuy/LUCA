import { z } from "zod";
import type { TaskPayload } from "../db/schema";

export interface TaskContext {
  taskId: string;
  signal: AbortSignal;
  maxSteps: number;
  step<T>(run: (payload: TaskPayload, signal: AbortSignal) => Promise<T>): Promise<T>;
}

type Handler = { payload: z.ZodType; run(context: TaskContext): Promise<string> };

export const registry: ReadonlyMap<string, Handler> = new Map([
  ["mock_slow_research", {
    payload: z.strictObject({
      topic: z.string().trim().min(1).max(240).optional(),
      durationSeconds: z.number().int().min(5).max(10).optional(),
    }),
    async run(context) {
      let topic: unknown;
      for (let i = 0; i < 5; i++) {
        topic = await context.step(async (payload, signal) => {
          await Bun.sleep(typeof payload.durationSeconds === "number" ? payload.durationSeconds * 200 : 1000);
          signal.throwIfAborted();
          return payload.topic;
        });
      }
      return `Mock research complete: ${topic ?? "general topic"}`;
    },
  }],
]);
