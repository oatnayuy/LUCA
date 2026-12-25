// Export only model inputs by default. Import observe() in an isolated, migrated test
// database with a fresh queue, worker and synthetic identities. Never point at a live DB.
import { asc, eq } from "drizzle-orm";
import { sign } from "hono/jwt";
import { formatUserMessage } from "../src/context/assembler";
import { asyncTasks, discoveryTurns, followUps, inboxEvents, messages, sessions } from "../src/db/schema";
import { createGateway } from "../src/gateway/http";
import { guardrails } from "../src/gateway/guardrails";
import { parseProactiveConfig } from "../src/proactive/config";
import { runDiscovery } from "../src/proactive/discoveryWorker";
import { plan } from "./conversation-eval/semantic";

type Resources = Pick<Parameters<typeof createGateway>[0], "db" | "models" | "dispatch" | "redis" | "prefix">;
type Input = ReturnType<typeof plan>[number];

export async function observe(input: Input, resources: Resources) {
  const { db, prefix, models } = resources;
  const userId = crypto.randomUUID();
  const [session] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
  const sessionId = session.id;
  const memory = {
    async getSnapshot() { return ""; }, async recall() { return input.memory ?? ""; },
    ingestTurnAsync() {}, async flush() {},
  };
  const config = parseProactiveConfig(input.policy ? JSON.stringify({
    discovery: { policy: input.policy, mode: "current", tools: [], batchSize: 1 },
  }) : undefined);
  for (const [user, answer] of input.history ?? []) {
    await db.insert(messages).values([
      { sessionId, role: "user", status: "done", content: formatUserMessage(user, new Date(), []) },
      { sessionId, role: "assistant", status: "done", content: answer },
    ]);
  }
  const start = Date.now();
  async function state() {
    const reminders = await db.select({ id: followUps.id, source: followUps.source, objective: followUps.objective,
      state: followUps.state, dueAt: followUps.dueAt, revision: followUps.revision, evidence: followUps.evidence })
      .from(followUps).where(eq(followUps.sessionId, sessionId));
    const tasks = await db.select({ id: asyncTasks.id, status: asyncTasks.status, payload: asyncTasks.payload,
      resultSummary: asyncTasks.resultSummary }).from(asyncTasks).where(eq(asyncTasks.userId, userId));
    const inboxIds = await db.select({ id: inboxEvents.taskId }).from(inboxEvents).where(eq(inboxEvents.userId, userId));
    return { start: new Date(start), elapsed: Date.now() - start, reminders, tasks, inboxIds: inboxIds.map(r => r.id) };
  }
  if (input.route === "discovery") {
    const [turn] = await db.insert(messages).values({ sessionId, role: "user", content: input.input, status: "done" }).returning();
    await db.insert(discoveryTurns).values({ sessionId, namespace: prefix, messageId: turn.id });
    const result = await runDiscovery({ db, prefix, config, model: models.primary, memory }, sessionId);
    const [record] = await db.select().from(discoveryTurns).where(eq(discoveryTurns.messageId, turn.id));
    return { ...await state(), messageId: turn.id, processed: !!record?.processedAt, result };
  }
  const authSecret = crypto.randomUUID();
  const gateway = createGateway({ ...resources, memory, proactive: config, authSecret, guardrails,
    threshold: 80000, keepRecentTokens: 20000, summarize: () => async () => { throw Error("unexpected summary"); } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 90, fetch: gateway.app.fetch });
  try {
    const token = await sign({ sub: userId, aud: "luca", exp: Math.floor(Date.now()/1000) + 300 }, authSecret, "HS256");
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    const res = await fetch(new URL("/chat/stream", server.url), { method: "POST", headers,
      body: JSON.stringify({ scope: { scopeType: "main" }, text: input.input }), signal: AbortSignal.timeout(75000) });
    const events = (await res.text()).split("\n\n").filter(b => /^event: /m.test(b)).map(b => ({
      type: b.match(/^event: (.+)$/m)?.[1], data: JSON.parse(b.match(/^data: (.+)$/m)![1]),
    }));
    const history = await db.select({ role: messages.role, status: messages.status, content: messages.content,
      toolCalls: messages.toolCalls, toolName: messages.toolName, toolCallId: messages.toolCallId })
      .from(messages).where(eq(messages.sessionId, sessionId)).orderBy(asc(messages.seq));
    let saved = await state();
    const until = Date.now() + 65000;
    while (saved.tasks.some(t => t.status === "pending" || t.status === "running") && Date.now() < until) {
      await Bun.sleep(100);
      saved = await state();
    }
    const inbox = await (await fetch(new URL("/inbox", server.url), { headers })).json();
    return { ...saved, http: res.status, events: events.map(e => e.type), history, inbox,
      reply: events.filter(e => e.type === "delta").map(e => e.data.text).join("") };
  } finally {
    server.stop(true);
    await gateway.close();
  }
}

if (import.meta.main) {
  const group = Bun.argv[2] ?? "migration";
  if (group !== "migration" && group !== "control" && group !== "companion") throw Error("Unknown group");
  console.log(JSON.stringify(plan(group)));
}
