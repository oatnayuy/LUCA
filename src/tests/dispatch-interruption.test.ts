import { expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cases } from "../../scripts/agent-eval/chat";
import { asyncTasks, inboxEvents } from "../db/schema";
import { gatewayFixture, main, sse } from "./gatewayFixture";
import { call, finish, MockLanguageModelV4, modelStream } from "./model";

// This is a separate gateway trial, not a lookup by an evaluation ledger's task ID.
for (const id of ["memory-1", "memory-3"]) for (const path of ["missing source", "authorized"]) {
  test(id + " gateway interruption after " + path, async () => {
    const scenario = cases.find(s => s.id === id)!;
    const source = "山风🌿 落在 A3 纸上";
    const text = scenario.input + (path === "authorized" ? " 另外请把「" + source + "」交后台统计字符数。" : "");
    const job = { taskType: "run_skill", title: "sensitive-title", payload: {
      skill: "text_metrics", text: source, objective: "精确统计字符数", fields: ["characters"],
    } };
    const dispatch = "dispatch_async_task";
    const model = new MockLanguageModelV4({ doStream: [
      ...(scenario.memory ? [modelStream(call("recall_memory", { query: "sensitive-query" }), finish("tool-calls"))] : []),
      modelStream(call(dispatch, job, "script-dispatch"), finish("tool-calls")),
      modelStream({ type: "text-start", id: "part" }, { type: "text-delta", id: "part", delta: "中断" },
        { type: "error", error: new Error("scripted stream failure") }),
    ] });
    const f = await gatewayFixture(model, {
      async recall() { return scenario.memory ?? ""; }, async getSnapshot() { return ""; },
      ingestTurnAsync() {}, async flush() {},
    }, undefined, 10);
    const enqueued = spyOn(f.tasks.dispatch, "enqueue");
    const notified = spyOn(f.tasks.dispatch, "notify");
    try {
      const events = sse(await f.post("/chat/stream", { scope: main, text }));
      const { data } = await events.next("ready");
      await events.next("failed");
      await events.close();
      expect(model.doStreamCalls).toHaveLength(scenario.memory ? 3 : 2);
      const rows = await f.rows(data.sessionId);
      expect(rows.flatMap(row => row.toolCalls ?? []).filter(c => c.toolName === dispatch))
        .toMatchObject([{ toolCallId: "script-dispatch" }]);
      const tools = rows.filter(row => row.role === "tool");
      expect(tools.map(row => row.toolName)).toEqual(scenario.memory ? ["recall_memory", dispatch] : [dispatch]);
      const receipt = tools.at(-1)!;
      expect(receipt.toolCallId).toBe("script-dispatch");
      const result = JSON.parse(receipt.content!).value;
      const tasks = await f.db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId));
      if (path === "authorized") {
        expect(result.status).toBe("pending");
        expect(tasks).toMatchObject([{ id: result.taskId, status: "pending", payload: { text: source } }]);
        expect(enqueued).toHaveBeenCalledTimes(1);
        expect(enqueued.mock.calls[0][0]).toBe(result.taskId);
      } else {
        expect(result.status).toBe("material_mismatch");
        expect(result.taskId).toBeUndefined();
        expect(tasks).toEqual([]);
        expect(enqueued).not.toHaveBeenCalled();
      }
      expect(await f.db.select().from(inboxEvents).where(eq(inboxEvents.userId, f.userId))).toEqual([]);
      expect(notified).not.toHaveBeenCalled();
    } finally {
      enqueued.mockRestore();
      notified.mockRestore();
      await f.close();
    }
  });
}
