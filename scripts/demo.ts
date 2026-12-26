import assert from "node:assert/strict";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { MemorySession } from "../src/memory/interface";
import { noEvidence, noMemoryReply } from "../src/memory/evidence";
import { memoryKey } from "../src/memory/scope";
import { orchestrate } from "../src/orchestrator/loop";
import { workerLimits } from "../src/skills/budget";
import { skillPayload } from "../src/skills/catalog";
import { createSkills } from "../src/skills/runtime";
import { call, finish, generated, MockLanguageModelV4, modelStream, reply } from "../src/tests/model";
import { registry } from "../src/workers/registry";

const main = { userId: "demo", id: "home", scopeType: "main" } as const;
const side = { ...main, id: "room", scopeType: "side" } as const;
const schedule = "09:00  Publish the release\n10:00  Approve the release";
const request = "Review this schedule in the background and count the lines.";
const question = "Who owns release approvals?";
const finding = "Publication precedes approval by one hour.";
const assignment = z.strictObject({
  taskType: z.literal("run_skill"), title: z.string(), payload: skillPayload("main"),
});

// Script the model's choices, then check what actually ran and what reached the client.
async function turn(session: MemorySession, user: string, tools: ToolSet, ...steps: ReturnType<typeof modelStream>[]) {
  const skills = createSkills(session.scopeType, { role: "chat", delegate: session.scopeType === "main" });
  let text = "";
  const rows = await orchestrate(new MockLanguageModelV4({ doStream: steps }), {
    instructions: [{ role: "system", content: skills.overview }],
    messages: [{ role: "user", content: user }], tools, skills,
  }, session.id, new AbortController().signal, async delta => { text += delta; });
  const results = rows.filter(row => row.role === "tool");
  assert.equal(results.length, 1);
  assert(results[0].content && text);
  const receipt = JSON.parse(results[0].content);
  assert.equal(receipt.type, "json");
  return { text, receipt: receipt.value };
}

export async function runDemo(write: (line: string) => void, review = JSON.stringify({ finding })) {
  const say = (label: string, text: string) => write(label.padEnd(9) + text);
  write("LUCA  /  Offline demo");
  write("Scripted model and client. In-memory queue, memory banks and inbox.");
  write("");
  write("1   Queue a background review");
  say("You", request);
  for (const line of schedule.split("\n")) say("", line);

  const queue: z.infer<typeof assignment>[] = [];
  const taskId = "#1";
  const submitted = await turn(main, request + "\n" + schedule, {
    dispatch_async_task: tool({
      inputSchema: assignment,
      execute(job) {
        queue.push(job);
        return { taskId, status: "pending" };
      },
    }),
  }, modelStream(call("dispatch_async_task", {
    taskType: "run_skill", title: "Release schedule",
    payload: {
      skill: "review_text", objective: "Identify a scheduling conflict.", text: schedule,
      checks: [{ skill: "text_metrics", range: "full", fields: ["lines"] }],
      deliverable: { format: "json", requiredFields: ["finding", "lines"] },
    },
  }), finish("tool-calls")), reply("I've queued the review."));
  assert.deepEqual(submitted.receipt, { taskId, status: "pending" });
  assert.equal(queue.length, 1);
  const { skill, checks = [] } = queue[0].payload;
  const skills = [skill, ...checks.map(check => check.skill)];
  say("LUCA", submitted.text);
  say("Queue", `${taskId}  ${submitted.receipt.status}  /  ${skills.join(" + ")}`);

  write("");
  write("2   Ask the same question in two conversations");
  say("You", question);
  // Both rooms share an account. Another account's empty lookup stops before the scripted name.
  const memories = new Map([[memoryKey("demo", main), "Mina Chen."]]);
  const other = { ...side, userId: "another-account" };
  for (const session of [main, side, other]) {
    const answer = await turn(session, question, {
      recall_memory: tool({
        inputSchema: z.object({ query: z.literal("release approvals") }),
        execute: () => memories.get(memoryKey("demo", session)) ?? noEvidence,
      }),
    }, modelStream(call("recall_memory", { query: "release approvals" }), finish("tool-calls")), reply("Mina Chen."));
    assert.deepEqual(answer.receipt, session === other ? noEvidence : "Mina Chen.");
    assert.equal(answer.text, session === other ? noMemoryReply(question) : answer.receipt);
    say(session === main ? "Main" : session === other ? "Other" : "Side", answer.text);
  }

  let connected = false;
  say("Client", "Disconnected");
  const job = queue.shift();
  assert(job && job.payload.text === schedule);
  const handler = registry.get(job.taskType);
  assert(handler);
  const evidence: string[] = [];
  const signal = new AbortController().signal;
  const summary = await handler.run({
    taskId, signal, maxSteps: workerLimits.steps,
    model: new MockLanguageModelV4({ doGenerate: generated({ type: "text", text: review }) }),
    onEvidence: name => evidence.push(name),
    step: run => run(job.payload, signal, main.scopeType),
  });
  assert.deepEqual(evidence, ["count_text"]);
  const inbox = new Map([[taskId, summary]]);
  say("Worker", `${taskId}  completed  /  ${evidence[0]} verified`);

  function syncInbox() {
    if (!connected) return;
    for (const [id, message] of inbox) {
      const result = JSON.parse(message);
      assert.deepEqual(result, { finding, lines: 2 });
      say("Inbox", `${id}  ${result.finding} (${result.lines} lines)`);
      assert(inbox.delete(id));
      say("Client", `Acknowledged ${id}  /  ${inbox.size} unread`);
    }
  }
  syncInbox();
  assert(inbox.has(taskId));
  write("");
  write("3   Reconnect and check the inbox");
  connected = true;
  syncInbox();
  assert.equal(inbox.size, 0);
}

function terminalLine(line: string) {
  if (/^(LUCA  \/|\d   )/.test(line)) return `\x1b[1;36m${line}\x1b[0m`;
  if (line.startsWith("Scripted ")) return line;
  return line.replace(/^\w+/, label => `\x1b[1;32m${label}\x1b[0m`);
}

if (import.meta.main) {
  const color = process.stdout.isTTY && process.env.NO_COLOR === undefined;
  await runDemo(line => console.log(color ? terminalLine(line) : line));
}
