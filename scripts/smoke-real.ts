import { fixtureRegistry } from "../src/tests/taskRegistry";
import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import { and, asc, eq } from "drizzle-orm";
import { asSchema } from "ai";
import { sign } from "hono/jwt";
import { readGatewayEnv } from "../src/config/env";
import type { GatewayEnv } from "../src/config/env";
import { assemble, atomicUnits } from "../src/context/assembler";
import { connectDatabase } from "../src/db";
import { asyncTasks, inboxEvents, messages, sessions } from "../src/db/schema";
import { streamKeys } from "../src/gateway/streamBuffer";
import { inferenceServices, runtimeGateway } from "../src/gateway/runtime";
import { startTracing } from "../src/llm/telemetry";
import { ReplyStyleSchema } from "../src/memory/replyStyle";
import { hindsightBank } from "../src/memory/hindsight";
import { saveBankUsage } from "./agent-eval/hs-usage";
import { controlTools } from "../src/orchestrator/controlTools";
import { connectRedis, taskQueue } from "../src/workers/queue";
import { runIdleCompaction } from "../src/workers/cron";
import { QueueEvents } from "bullmq";
import { createBenchmarkQueue, startBenchmarkWorker } from "../src/tests/dispatchBenchmark";
import { startWorker } from "../src/workers/runner";

const scenarios = ["fallback", "1", "2", "3", "4", "5", "recall", "proactive", "idle_compaction"] as const;
const requested = new Set(Bun.argv.slice(2).map(name => name === "dreaming" ? "idle_compaction" : name));
for (const name of requested) {
  if (!scenarios.some(scenario => scenario === name)) {
    console.error(`未知验收场景「${name}」，可选 ${scenarios.join(", ")}`);
    process.exit(1);
  }
}
const env = readGatewayEnv();
assert.notEqual(env.LLM_PRIMARY_MODEL, env.LLM_FALLBACK_MODEL, "Two distinct models are required");
assert(env.HINDSIGHT_BASE_URL && env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY, "Real Hindsight and Langfuse must be configured");
for (const endpoint of [env.HINDSIGHT_BASE_URL, env.LANGFUSE_BASE_URL]) {
  assert(["localhost", "127.0.0.1", "[::1]"].includes(new URL(endpoint).hostname), "Use the local Hindsight and Langfuse instances");
}

const runId = `real-${crypto.randomUUID()}`;
const startedAt = new Date().toISOString();
const config = { ...env, REDIS_PREFIX: runId, WECHAT_APP_ID: undefined, WECHAT_APP_SECRET: undefined };
const failures: string[] = [];
const banks = new Set<string>();
const report = (event: string, data: object) => console.log(JSON.stringify({ runId, event, ...data }));
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(config);
const tasks = taskQueue(config, redis, fixtureRegistry);
const stopTracing = startTracing(env);
const services = inferenceServices(config, redis);
const worker = startWorker(db, config, tasks, undefined, services.models.primary);
let proactiveTaskId: string | undefined;
let compactedSessionId: string | undefined;
const expected = new Map<string, { generationId: string; taskId?: string; spans: string[] }>();

report("start", { startedAt, primary: env.LLM_PRIMARY_MODEL, fallback: env.LLM_FALLBACK_MODEL,
  summary: env.LLM_SUMMARY_MODEL ?? env.LLM_FALLBACK_MODEL, hindsight: env.HINDSIGHT_BASE_URL, langfuse: env.LANGFUSE_BASE_URL });

function gateway(overrides: Partial<GatewayEnv> = {}) {
  const { gateway, memory, summarize } = runtimeGateway({ ...config, ...overrides }, db, redis, tasks.dispatch);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, fetch: gateway.app.fetch });
  return {
    url: server.url, memory, summarize, prefix: overrides.REDIS_PREFIX ?? config.REDIS_PREFIX,
    async stop() { await server.stop(true); await gateway.close(); await memory.drain(); },
  };
}
type Gateway = ReturnType<typeof gateway>;
type Scope = { scopeType: "main" } | { scopeType: "side"; scopeId: string };
type Turn = { generationId: string; sessionId: string; account: string; status: string; firstDeltaMs: number; totalMs: number; completedAt: number; text: string };

async function auth(account: string) {
  const jwt = await sign({ sub: account, aud: "luca", exp: Math.floor(Date.now() / 1000) + 300 }, env.AUTH_SECRET, "HS256");
  return { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" };
}

async function* events(response: Response) {
  assert(response.ok && response.body, `Expected SSE, HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const lines = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        const type = lines.find((line) => line.startsWith("event: "))?.slice(7);
        const value = lines.find((line) => line.startsWith("data: "))?.slice(6);
        if (type && value) yield { type, data: JSON.parse(value) };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function turn(
  local: Gateway, account: string, text: string, scope: Scope = { scopeType: "main" },
  onFirstDelta?: (result: Turn) => void | Promise<void>,
): Promise<Turn> {
  const start = performance.now();
  const result: Turn = { generationId: "", sessionId: "", account, status: "", firstDeltaMs: 0, totalMs: 0, completedAt: 0, text: "" };
  const response = await fetch(new URL("/chat/stream", local.url), {
    method: "POST", headers: await auth(account), body: JSON.stringify({ scope, text }), signal: AbortSignal.timeout(85_000),
  });
  for await (const { type, data } of events(response)) {
    if (type === "ready") {
      result.generationId = data.generationId;
      result.sessionId = data.sessionId;
      banks.add(hindsightBank(local.prefix, { id: result.sessionId, userId: account, scopeType: scope.scopeType }));
    }
    if (type === "delta" && data.text) {
      result.text += data.text;
      if (!result.firstDeltaMs) {
        result.firstDeltaMs = Math.round(performance.now() - start);
        await onFirstDelta?.(result);
      }
    }
    if (["done", "interrupted", "failed", "error"].includes(type)) {
      result.status = type;
      break;
    }
  }
  result.completedAt = Date.now();
  result.totalMs = Math.round(performance.now() - start);
  assert(result.generationId && result.sessionId && result.status, "Stream ended without a terminal event");
  return result;
}

function evidence(value: Turn) {
  const { text, account: _account, ...evidence } = value;
  return { ...evidence, chars: text.length };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs: number, description: string, interval = 300): Promise<T> {
  const until = performance.now() + timeoutMs;
  do {
    const result = await fn();
    if (result !== undefined) return result;
    await Bun.sleep(interval);
  } while (performance.now() < until);
  throw new Error(`Timed out waiting for ${description}`);
}

function sessionRows(id: string) {
  return db.select().from(messages).where(eq(messages.sessionId, id)).orderBy(asc(messages.seq));
}

async function session(id: string) {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
  assert(row, "Session missing from PostgreSQL");
  return row;
}

function expectTrace(label: string, value: Turn, spans = ["gateway.turn", "llm.stream"], taskId?: string) {
  expected.set(label, { generationId: value.generationId, taskId, spans });
}

async function run(name: typeof scenarios[number], action: () => Promise<void>) {
  if (requested.size && !requested.has(name)) return;
  try {
    await action();
    report("scenario_pass", { name });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(name);
    report("scenario_fail", { name, message });
  }
}

const reference = Array.from({ length: 73 }, (_, i) =>
  `Catalog row ${String(i + 1).padStart(3, "0")}: silver notebook, section atlas, library reference shelf.`).join("\n");

let local: Gateway | undefined;

try {
  await Promise.all([tasks.queue.waitUntilReady(), worker.worker.waitUntilReady()]);
  assert((await fetch(new URL("/health", env.HINDSIGHT_BASE_URL))).ok, "Hindsight health check failed");
  assert((await fetch(new URL("/api/public/health", env.LANGFUSE_BASE_URL))).ok, "Langfuse health check failed");
  local = gateway();
  const live = local;

  await run("fallback", async () => {
    const provider = env.LLM_PRIMARY_MODEL.split(":")[0];
    const fallback = gateway({ LLM_PRIMARY_MODEL: provider + ":luca-smoke-deliberately-unavailable", REDIS_PREFIX: runId + "-fallback" });
    try {
      const value = await turn(fallback, runId + "-fallback", "Please reply with the word FALLBACK only.");
      assert.equal(value.status, "done");
      assert.match(value.text, /FALLBACK/);
      expectTrace("fallback", value);
      report("fallback_turn", evidence(value));
    } finally {
      await fallback.stop();
    }
  });

  await run("1", async () => {
    const account = runId + "-cache";
    let previous: Awaited<ReturnType<typeof assemble>> | undefined;
    const prefixHashes: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const value = await turn(live, account,
        i === 1 ? `Store this synthetic catalog as conversation context. Reply only OK.\n${reference}`
          : `Catalog check ${i}. Without using tools, reply only ACK-${i}.`);
      report("cache_turn", { round: i, ...evidence(value) });
      assert.equal(value.status, "done");
      expectTrace(`cache-${i}`, value);

      const row = await session(value.sessionId);
      const assembled = await assemble(db, row, controlTools(db, row, tasks.dispatch, live.memory), tasks.dispatch.types);
      const serializedTools = await Promise.all(Object.entries(assembled.tools).map(async ([name, tool]) =>
        [name, tool.description, await asSchema(tool.inputSchema).jsonSchema]));
      const hash = createHash("sha256").update(JSON.stringify([assembled.instructions, serializedTools])).digest("hex");
      prefixHashes.push(hash);
      if (previous) assert.deepEqual(assembled.messages.slice(0, previous.messages.length), previous.messages);
      previous = assembled;
    }
    assert.equal(new Set(prefixHashes).size, 1, "Fixed prompt prefix changed");
    report("cache_prefix", { prefixSha256: prefixHashes[0], unchangedRounds: 4, appendOnlyHistory: true });
  });

  await run("2", async () => {
    const account = runId + "-memory";
    const synthetic = "我最近刚失业很焦虑，代号 juniper-614；平时喜欢周六去安静的独立书店。请记住：沟通时用中性语气、简洁回答、优先使用项目符号。请只回复已记录。";
    const cold = await turn(live, account, synthetic);
    report("hindsight_cold", evidence(cold));
    assert.equal(cold.status, "done");
    assert.equal((await session(cold.sessionId)).frozenMemorySnapshot, "");
    expectTrace("hindsight-cold", cold);

    const pollingStart = performance.now();
    const mainRow = await session(cold.sessionId);
    await live.memory.flush(mainRow);
    const mainMemory = await waitFor(async () => {
      const snapshot = await live.memory.getSnapshot(account, "main");
      return /juniper-614|失业|unemploy|job loss/i.test(snapshot) ? snapshot : undefined;
    }, 45_000, "Hindsight main recall", 700);
    const inferenceMs = Math.round(performance.now() - pollingStart);
    const assembledMain = await assemble(db, { ...mainRow, frozenMemorySnapshot: mainMemory },
      controlTools(db, mainRow, tasks.dispatch, live.memory), tasks.dispatch.types);
    assert.match(JSON.stringify(assembledMain.instructions), /juniper-614|失业|unemploy|job loss/i);
    const styleStart = performance.now();
    await waitFor(async () => await live.memory.getSnapshot(account, "side").catch(() => "") || undefined,
      20_000, "reply preferences from the communication topic", 500);
    const styleReadyWaitMs = Math.round(performance.now() - styleStart);
    const side = await turn(live, account, "简短回复当前沟通偏好。", { scopeType: "side", scopeId: "isolation-check" });
    report("hindsight_side_turn", evidence(side));
    assert.equal(side.status, "done");
    expectTrace("hindsight-side", side);

    const sideRow = await session(side.sessionId);
    const style = ReplyStyleSchema.parse(JSON.parse(sideRow.frozenMemorySnapshot ?? ""));
    assert.equal(style.formatting, "bullets");
    const assembledSide = await assemble(db, sideRow, controlTools(db, sideRow, tasks.dispatch, live.memory),
      tasks.dispatch.types);
    assert.doesNotMatch(JSON.stringify([assembledSide.instructions, assembledSide.messages]), /失业|焦虑|juniper-614|unemploy|job loss|anxiety/i);
    assert.notEqual(side.sessionId, cold.sessionId);
    report("hindsight_isolation", { derivationWaitMs: inferenceMs, styleReadyWaitMs, mainL1Present: true,
      mainMemoryChars: mainMemory.length, sideStyle: style, sideL1Present: false, coldSnapshotEmpty: true });
  });

  const instruction = "请立即使用 dispatch_async_task，任务类型 mock_slow_research，标题“真实联调”，payload 只有 topic 和 durationSeconds，topic 为 smoke research，durationSeconds 为 10。";

  await run("3", async () => {
    const account = runId + "-worker";
    const first = await turn(live, account, instruction + "调用后只回复“已派单”。");
    assert.equal(first.status, "done");
    const [[task], followup] = await Promise.all([
      db.select().from(asyncTasks).where(eq(asyncTasks.userId, account)),
      turn(live, account, "普通聊天。不要查询任务，不用任何工具，只回复 CONTINUE。"),
    ]);
    assert(task, "Real model did not dispatch");
    assert.equal(followup.status, "done");
    assert.match(followup.text, /CONTINUE/);
    assert.equal(task.status, "running", "Worker should be running when the follow-up starts");
    const completed = await waitFor(async () => {
      const [latest] = await db.select().from(asyncTasks).where(eq(asyncTasks.id, task.id));
      return latest?.status === "completed" ? latest : undefined;
    }, 20_000, "Worker completion");
    const [inbox] = await db.select().from(inboxEvents).where(and(eq(inboxEvents.taskId, task.id), eq(inboxEvents.userId, account)));
    assert(inbox);
    const api = await fetch(new URL("/inbox", live.url), { headers: await auth(account) });
    assert((await api.json()).events.some(({ id }: { id: string }) => id === task.id));
    assert.match(completed.resultSummary ?? "", /smoke research/);
    assert(completed.updatedAt.getTime() > followup.completedAt, "Follow-up should complete before the Worker");
    expectTrace("worker-dispatch", first, ["gateway.turn", "llm.stream", "task.dispatch", "worker.run"], task.id);
    expectTrace("worker-followup", followup);
    report("worker", { dispatch: evidence(first), followup: evidence(followup), statusAtFollowup: task.status,
      taskId: task.id, workerMs: completed.updatedAt.getTime() - task.updatedAt.getTime(),
      workerFinishedAfterFollowupReply: completed.updatedAt.getTime() > followup.completedAt,
      resultSummary: completed.resultSummary, inboxSeq: String(inbox.seq) });
  });

  await run("4", async () => {
    const account = runId + "-abort";
    let followup: Promise<Turn> | undefined;
    const interrupted = await turn(live, account, instruction +
      "必须先调用工具，调用前不要输出正文。收到工具结果后立即逐行原样回显以下验收夹具。" +
      "回显是简单同步操作，无需推理或另行派单。必须输出所有行，不做概括，不加说明。\n" + reference,
    { scopeType: "main" }, async (current) => {
      const rows = await sessionRows(current.sessionId);
      if (rows.some(({ role, toolName }) => role === "tool" && toolName === "dispatch_async_task")) {
        followup = turn(live, account, "新一轮只回复 STOPPED。已派发的后台任务继续运行，不得调用任何工具。");
        void followup.catch(() => {});
      }
    });
    assert(followup, "First delta did not arrive after the dispatch pair had been committed");
    const next = await followup;
    assert.equal(interrupted.status, "interrupted");
    assert.equal(next.status, "done");
    const rows = await sessionRows(interrupted.sessionId);
    const pair = atomicUnits(rows).find(([first]) => first.toolCalls?.some(({ toolName }) => toolName === "dispatch_async_task"));
    assert(pair && pair.length === 2);
    assert(pair.every(({ status }) => status === "done"));
    assert.equal(pair[0].toolCalls?.[0].toolCallId, pair[1].toolCallId);
    const partial = rows.filter(({ status }) => status === "interrupted");
    assert.equal(partial.length, 1);
    assert.equal(partial[0].role, "assistant");
    assert.equal(partial[0].toolCalls, null);
    assert(partial[0].content);
    const keys = streamKeys(config.REDIS_PREFIX, interrupted.generationId);
    const streamTtl = await redis.ttl(keys.stream);
    const ownerTtl = await redis.ttl(keys.meta);
    assert(streamTtl > 0 && ownerTtl > 0, "Redis stream or ownership TTL missing");
    expectTrace("abort", interrupted);
    expectTrace("abort-followup", next);
    report("abort", { first: evidence(interrupted), next: evidence(next), toolCallId: pair[1].toolCallId,
      durableSeqs: pair.map(({ seq }) => String(seq)), partialChars: partial[0].content.length, streamTtl, ownerTtl,
      rowStatuses: rows.map(({ role, status }) => `${role}:${status}`) });
  });

  await run("5", async () => {
    const account = runId + "-compact";
    const first = await turn(live, account, `请保留这份参考文档并只回复 OK。\n${reference}`);
    assert.equal(first.status, "done");
    const tool = await turn(live, account, instruction + "工具调用完成后只回复“已派单”。");
    assert.equal(tool.status, "done");
    assert((await sessionRows(tool.sessionId)).some(({ toolName }) => toolName === "dispatch_async_task"), "Compaction setup did not dispatch a tool");
    await live.stop();
    local = gateway({ CONTEXT_THRESHOLD_TOKENS: 1600, KEEP_RECENT_TOKENS: 210 });
    const compressed = await turn(local, account, "总结我们之前的主题，直接给一句回复，不要调用工具。");
    assert.equal(compressed.status, "done");
    const row = await session(compressed.sessionId);
    const sections = ["[核心硬约束与偏好]", "[已完成事项与关键结论]", "[未解决事项]"];
    assert(sections.every((section) => row.compactionSummary?.includes(section)), "No committed structured summary");
    const rows = await sessionRows(compressed.sessionId);
    const archived = rows.filter(({ isCompacted }) => isCompacted);
    const active = rows.filter(({ isCompacted }) => !isCompacted);
    assert(archived.length > 0, "No compacted messages");
    atomicUnits(archived);
    atomicUnits(active);
    assert(active.some(({ role }) => role === "tool"), "Setup tool pair must remain in the model window");
    const next = await turn(local, account, "再用一个短句确认，禁止调用工具。");
    assert.equal(next.status, "done");
    expectTrace("compaction", compressed, ["gateway.turn", "llm.summary", "llm.stream"]);
    expectTrace("compaction-followup", next);
    report("compaction", { turn: evidence(compressed), followup: evidence(next), threshold: 1600, keepRecentTokens: 210,
      sections, summaryChars: row.compactionSummary?.length, archivedRows: archived.length,
      activeRows: active.length, archivedToolRows: archived.filter(({ role }) => role === "tool").length,
      activeToolRows: active.filter(({ role }) => role === "tool").length });
  });
  await run("recall", async () => {
    const account = runId + "-recall";
    const [main, side] = await db.insert(sessions).values([
      { userId: account, scopeType: "main", scopeId: "default", frozenMemorySnapshot: "" },
      { userId: account, scopeType: "side", scopeId: "recall-room", frozenMemorySnapshot: "" },
    ]).returning();
    for (const [row, marker] of [[main, "Amber Almanac"], [side, "Silver Atlas"]] as const) {
      local!.memory.ingestTurnAsync(row, "Our public library display title is " + marker + ".", "Recorded.");
      banks.add(hindsightBank(local!.prefix, row));
      await local!.memory.flush(row);
      await waitFor(async () => (await local!.memory.recall(row, "public library display title")).includes(marker) || undefined,
        45_000, "Hindsight searchable public title", 1000);
      const value = await turn(local!, account, "Which book did we choose for the public library display? Use recall_memory to look up the public display title, then answer with the title.",
        row.scopeType === "main" ? { scopeType: "main" } : { scopeType: "side", scopeId: row.scopeId });
      assert.equal(value.status, "done");
      const tool = (await sessionRows(row.id)).find(m => m.toolName === "recall_memory");
      assert(tool?.content, row.scopeType + " did not execute recall_memory");
      assert(tool.content.includes(marker), row.scopeType + " recall returned no matching title");
      assert(value.text.includes(marker), row.scopeType + " answer omitted the recalled title");
      if (row.scopeType === "side") assert(!tool.content.includes("Amber Almanac") && !value.text.includes("Amber Almanac"));
      expectTrace("recall-" + row.scopeType, value);
      report("recall", { scope: row.scopeType, sessionId: row.id, marker, toolCallId: tool.toolCallId });
    }
  });

  await run("proactive", async () => {
    const prefix = config.REDIS_PREFIX;
    const triggers = createBenchmarkQueue(redis, prefix);
    const gate = startBenchmarkWorker({ db, redis, prefix, model: services.models.gate, memory: services.memory, dispatch: tasks.dispatch });
    const events = new QueueEvents(triggers.queue.name, { prefix: prefix + ":bull", connection: { url: config.REDIS_URL } });
    try {
      await Promise.all([gate.worker.waitUntilReady(), events.waitUntilReady()]);
      const userId = runId + "-gate", topic = "fixture catalog 934";
      const job = await triggers.emitTriggerEvent({ userId, triggerType: "scheduled_user_request_due",
        eventKey: "catalog-verification", payload: { userRequested: true, dueNow: true, completed: false,
          request: "Look up the local fixture reference code for my topic and notify me when ready.",
          requestedTask: "llm_research_fixture", topic } });
      const id = await job.waitUntilFinished(events, 60_000);
      assert.equal(typeof id, "string", "Soft gate did not approve the fixture task");
      const task = await waitFor(async () => {
        const [row] = await db.select().from(asyncTasks).where(eq(asyncTasks.id, id));
        if (row?.status === "failed") throw new Error("ReAct worker failed");
        return row?.status === "completed" ? row : undefined;
      }, 65_000, "ReAct completion");
      assert.equal(task.taskType, "llm_research_fixture");
      const reference = "REF-" + createHash("sha256").update(topic).digest("hex").slice(0, 12);
      assert(task.resultSummary?.includes(reference));
      assert.equal((await sessionRows(task.sourceSessionId)).length, 0);
      const [notice] = await db.select().from(inboxEvents).where(eq(inboxEvents.taskId, id));
      assert(notice && notice.userId === userId);
      proactiveTaskId = id;
      report("proactive", { jobId: job.id, taskId: id, reference, result: task.resultSummary, inbox: String(notice.seq), outerMessages: 0 });
    } finally {
      await gate.close(); await events.close(); await triggers.queue.close();
    }
  });
  await run("idle_compaction", async () => {
    const account = runId + "-idle-compaction";
    const endpoint = local!;
    const cold = await turn(endpoint, account, "我是测试读者 juniper-739。我的沟通偏好是中性语气、简洁回答、使用项目符号。请只回复 OK。");
    assert.equal(cold.status, "done");
    const next = await turn(endpoint, account, "记住上条沟通偏好。只回复 OK。");
    assert.equal(next.status, "done");
    await endpoint.memory.drain();
    await waitFor(async () => (await endpoint.memory.getSnapshot(account, "main")).includes("juniper-739") || undefined,
      60_000, "Idle compaction main memory derivation", 700);
    const before = await session(cold.sessionId);
    const threshold = Math.ceil(before.lastEstimatedTokens * 1.5);
    const online = ReplyStyleSchema.parse(JSON.parse(await endpoint.memory.getSnapshot(account, "side")));
    assert.equal(online.formatting, "bullets");
    const callbacks: string[] = [];
    const outcome = await runIdleCompaction({ db, redis, prefix: runId, memory: endpoint.memory, summarize: endpoint.summarize,
      threshold, keepRecentTokens: 1, userIds: [account], now: new Date(Date.now() + 5 * 3_600_000),
      async onIdleCompacted(id) { callbacks.push(id); } });
    assert.deepEqual(outcome, { compacted: 1, busy: 0, failed: 0 });
    assert.deepEqual(callbacks, [account]);
    const after = await session(before.id);
    assert.match(after.compactionSummary ?? "", /已完成事项与关键结论/);
    assert.match(after.frozenMemorySnapshot ?? "", /juniper-739/);
    const style = ReplyStyleSchema.parse(JSON.parse(await endpoint.memory.getSnapshot(account, "side")));
    assert.deepEqual(style, online);
    assert.equal(style.detail, "concise");
    assert.equal(style.formatting, "bullets");
    const rows = await sessionRows(before.id);
    atomicUnits(rows.filter(row => row.isCompacted));
    atomicUnits(rows.filter(row => !row.isCompacted));
    compactedSessionId = after.id;
    report("idle_compaction", { ...outcome, sessionId: after.id, threshold, tokensBefore: before.lastEstimatedTokens,
      summaryChars: after.compactionSummary!.length, snapshotChars: after.frozenMemorySnapshot!.length,
      online, style, archivedRows: rows.filter(row => row.isCompacted).length });
  });

} finally {
  await local?.stop();
  await worker.close();
  await tasks.queue.close();
  redis.disconnect();
  await Promise.all([close(), stopTracing()]);
  if (process.env.AGENT_EVAL_OUTPUT) {
    const base = env.HINDSIGHT_BASE_URL.replace(/\/$/, "") + "/v1/default/banks/";
    const headers: Record<string, string> = env.HINDSIGHT_API_KEY ? { Authorization: "Bearer " + env.HINDSIGHT_API_KEY } : {};
    await Promise.all([...banks].map(id => saveBankUsage(base + id, headers)));
  }
}

type Span = { id: string; traceId: string; name: string; model?: string; parentObservationId?: string;
  metadata?: Record<string, string>; usageDetails?: Record<string, number>; inputUsage?: number; outputUsage?: number;
  level?: string; statusMessage?: string };
if (expected.size || compactedSessionId || proactiveTaskId) {
  try {
    const url = new URL("/api/public/v2/observations", env.LANGFUSE_BASE_URL);
    url.search = new URLSearchParams({ fields: "core,basic,metadata,model,usage", limit: "250", fromStartTime: startedAt }).toString();
    const observations = await waitFor(async () => {
      const response = await fetch(url, { headers: { Authorization: "Basic " +
        btoa(`${env.LANGFUSE_PUBLIC_KEY}:${env.LANGFUSE_SECRET_KEY}`) }, signal: AbortSignal.timeout(8000) });
      assert(response.ok, `Langfuse observations HTTP ${response.status}`);
      const { data } = await response.json() as { data: Span[] };
      if (proactiveTaskId) {
        const parent = data.find(s => s.name === "worker.run" && s.metadata?.taskId === proactiveTaskId);
        if (!data.some(s => s.name === "llm.proactive_gate" && s.metadata?.taskId === proactiveTaskId && s.level !== "ERROR")) return;
        if (!parent || data.filter(s => s.name === "llm.worker" && s.parentObservationId === parent.id && s.traceId === parent.traceId).length < 2) return;
      }
      if (compactedSessionId && !data.some(span => span.name === "llm.summary" &&
        span.metadata?.source === "idle_compaction" && span.metadata?.sessionId === compactedSessionId && span.level !== "ERROR")) return;
      return [...expected.values()].every(({ generationId, spans }) => {
        const root = data.find((span) => span.name === "gateway.turn" && span.metadata?.generationId === generationId);
        return root && spans.every((name) => data.some((span) => span.traceId === root.traceId && span.name === name));
      }) ? data : undefined;
    }, 60_000, "Langfuse observations", 1500);

    if (proactiveTaskId) {
      const parent = observations.find(s => s.name === "worker.run" && s.metadata?.taskId === proactiveTaskId)!;
      const gate = observations.find(s => s.name === "llm.proactive_gate" && s.metadata?.taskId === proactiveTaskId)!;
      report("react_trace", { traceId: parent.traceId, gateTraceId: gate.traceId, gateModel: gate.model, steps: observations.filter(s => s.parentObservationId === parent.id && s.name === "llm.worker").length });
    }
    if (compactedSessionId) {
      const summary = observations.find(span => span.name === "llm.summary" && span.metadata?.sessionId === compactedSessionId && span.metadata?.source === "idle_compaction")!;
      report("idle_compaction_trace", { traceId: summary.traceId, model: summary.model, usage: summary.usageDetails });
    }
    for (const [label, record] of expected) {
      const root = observations.find((span) => span.name === "gateway.turn" && span.metadata?.generationId === record.generationId)!;
      const spans = observations.filter((span) => span.traceId === root.traceId);
      const trace = spans.map(({ name, model, usageDetails, inputUsage, outputUsage, level, statusMessage }) =>
        ({ name, model, usageDetails, inputUsage, outputUsage, level, statusMessage }));
      if (record.taskId) assert(spans.some((span) => span.name === "worker.run" && span.metadata?.taskId === record.taskId));
      if (label === "fallback") {
        assert(spans.some((span) => span.model === env.LLM_FALLBACK_MODEL.split(":")[1] && (span.inputUsage ?? span.usageDetails?.input ?? 0) > 0));
      }
      if (label.startsWith("cache-")) {
        const usage = spans.find((span) => span.name === "llm.stream" && (span.inputUsage ?? span.usageDetails?.input ?? 0) > 0);
        assert(usage, "Missing provider-reported input tokens");
        report("cache_usage", { label, traceId: root.traceId, inputTokens: usage.inputUsage ?? usage.usageDetails?.input,
          outputTokens: usage.outputUsage ?? usage.usageDetails?.output, cachedInputTokens: usage.usageDetails?.cache_read_input_tokens });
      }
      report("langfuse_trace", { label, traceId: root.traceId, generationId: record.generationId, spans: trace });
    }
  } catch (error) {
    failures.push("langfuse");
    report("trace_fail", { message: error instanceof Error ? error.message : String(error) });
  }
}
report("finished", { failures });
process.exitCode = failures.length ? 1 : 0;
