import { tool } from "ai";
import type { ModelV4 } from "../llm/provider";
import type { TraceParent } from "../llm/telemetry";
import { createLlmWorkerHandler } from "./llmWorker";
import { z } from "zod";
import type { TaskPayload } from "../db/schema";

export interface TaskContext {
  taskId: string;
  model?: ModelV4;
  trace?: TraceParent;
  signal: AbortSignal;
  maxSteps: number;
  step<T>(run: (payload: TaskPayload, signal: AbortSignal) => Promise<T>): Promise<T>;
}

type Handler = { payload: z.ZodType; run(context: TaskContext): Promise<string> };

export const registry: ReadonlyMap<string, Handler> = new Map<string, Handler>([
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
  ["llm_research_fixture", {
    payload: z.strictObject({ topic: z.string().trim().min(1).max(240) }),
    async run(ctx) {
      if (!ctx.model) throw new Error("Worker model is not configured");
      return createLlmWorkerHandler({
        model: ctx.model,
        skillInstructions: "Look up the supplied topic using lookup_fixture once, then return its reference code.",
        tools: { lookup_fixture: tool({
          description: "Get the local fixture reference for a topic.",
          inputSchema: z.object({ topic: z.string().min(1).max(240) }),
          execute: ({ topic }) => "REF-" + new Bun.CryptoHasher("sha256").update(topic).digest("hex").slice(0, 12),
        }) },
      }).run(ctx);
    },
  }],
]);
