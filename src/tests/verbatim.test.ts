import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { asyncTasks, followUps, inboxEvents } from "../db/schema";
import { parseProactiveConfig } from "../proactive/config";
import { gatewayFixture, main } from "./gatewayFixture";
import { call, finish, MockLanguageModelV4, modelStream } from "./model";

const denial = "There are no scheduled reminders to cancel.";
for (const [label, chunks] of [
  ["whole", [denial]],
  ["split", ["There are no ", "scheduled", " reminders to cancel."]],
  ["no action", ["I submitted a task."]],
  ["partial acceptance", ["Both tasks ", "were submitted."]],
] as const) {
  test("gateway preserves chat independently of task state: " + label, async () => {
    const mixed = label === "partial acceptance";
    const submit = (text: string) => call("dispatch_async_task", {
      taskType: "run_skill", title: text,
      payload: { skill: "text_metrics", text, fields: ["characters"], objective: "Count characters" },
    });
    const model = new MockLanguageModelV4({ doStream: [
      ...(mixed ? [modelStream(submit("one"), submit("tw"), finish("tool-calls"))] : []),
      modelStream({ type: "text-start", id: "r" },
        ...chunks.map(delta => ({ type: "text-delta" as const, id: "r", delta })),
        { type: "text-end", id: "r" }, finish()),
    ] });
    const remembered: string[] = [];
    const f = await gatewayFixture(model, {
      async recall() { return ""; }, async getSnapshot() { return ""; }, async flush() {},
      ingestTurnAsync(_session, _user, answer) { remembered.push(answer); },
    }, undefined, 10, { proactive: parseProactiveConfig(JSON.stringify({
      discovery: { policy: "Review unfinished issues", mode: "current", tools: [], batchSize: 1 },
    })) });
    try {
      const text = mixed ? "Count “one” and “two” separately in the background." : "Don't remind me tomorrow";
      const response = await f.post("/chat/stream", { scope: main, text });
      const frames = (await response.text()).trim().split("\n\n");
      const data = (event: string) => frames.filter(frame => frame.includes("event: " + event + "\n"))
        .map(frame => JSON.parse(frame.match(/^data: (.+)$/m)![1]));
      expect(data("done")).toHaveLength(1);
      const received = data("delta").map(d => d.text).join("");
      const rows = await f.rows(data("ready")[0].sessionId);
      const tasks = await f.db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId));
      const receipts = rows.filter(r => r.role === "tool").map(r => JSON.parse(r.content!).value);
      expect(tasks.map(t => t.status)).toEqual(mixed ? ["pending"] : []);
      expect(receipts.map(r => r.status)).toEqual(mixed ? ["pending", "material_mismatch"] : []);
      if (mixed) {
        expect(receipts[0].taskId).toBe(tasks[0].id);
        expect(receipts[1].taskId).toBeUndefined();
        expect(tasks[0].payload).toMatchObject({ text: "one" });
        const prompt = JSON.stringify(model.doStreamCalls[1].prompt);
        expect(prompt).toContain(tasks[0].id);
        expect(prompt).toContain("material_mismatch");
      }
      expect(await f.db.select().from(followUps).where(eq(followUps.sessionId, data("ready")[0].sessionId))).toEqual([]);
      expect(await f.db.select().from(inboxEvents).where(eq(inboxEvents.userId, f.userId))).toEqual([]);
      expect(rows.at(-1)?.content).toBe(received);
      expect(remembered).toEqual([received]);
      expect(received).toBe(chunks.join(""));
    } finally { await f.close(); }
  });
}
