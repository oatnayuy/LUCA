import { tool } from "ai";
import { z } from "zod";
import { createLlmWorkerHandler } from "../workers/llmWorker";
import { registry, type TaskRegistry } from "../workers/registry";

// These handlers simulate useful work. Never advertise them on the production gateway.
export const fixtureRegistry: TaskRegistry = new Map([
  ...registry,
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
    evaluation: "isolated",
    async run(ctx) {
      if (!ctx.model) throw new Error("Worker model is not configured");
      return createLlmWorkerHandler({
        model: ctx.model,
        skillInstructions: "Look up the supplied topic using lookup_fixture once, then return its reference code.",
        completion: { tools: [{ tool: "lookup_fixture", bind: { topic: "topic" }, result: z.string().min(1) }] },
        tools: { lookup_fixture: tool({
          description: "Get the local fixture reference for a topic.",
          inputSchema: z.object({ topic: z.string().min(1).max(240) }),
          execute: ({ topic }) => "REF-" + new Bun.CryptoHasher("sha256").update(topic).digest("hex").slice(0, 12),
        }) },
      }).run(ctx);
    },
  }],
]);
