import { parseProactiveConfig } from "../../src/proactive/config";
import { wrapLanguageModel } from "ai";
import { saveBankUsage } from "./hs-usage";
import { eq } from "drizzle-orm";
import type { WorkerEnv } from "../../src/config/env";
import { atomicUnits } from "../../src/context/assembler";
import { summarizeWith } from "../../src/context/compactor";
import { followups, room, runJob } from "./journey";
import { hasPriorReceipt, lookupCheck } from "./lookup";
import { sessions } from "../../src/db/schema";
import type { TurnTiming } from "../../src/gateway/generate";
import { recoveredText } from "../../src/gateway/streamBuffer";
import { untilAborted } from "../../src/llm/abort";
import { createModels } from "../../src/llm/provider";
import type { ModelV4 } from "../../src/llm/provider";
import { noMemoryReply } from "../../src/memory/evidence";
import { createHindsightMemory, hindsightBank } from "../../src/memory/hindsight";
import type { MemoryProvider, MemorySession } from "../../src/memory/interface";
import { gatewayFixture, main, sse } from "../../src/tests/gatewayFixture";
import { call, MockLanguageModelV4, modelStream, finish, reply } from "../../src/tests/model";

type Fixture = Awaited<ReturnType<typeof gatewayFixture>>;
type Call = { model: string; started: number; first?: number; input?: number; output?: number; cached?: number; cacheKey: boolean };
const now = () => performance.now();
export type Usage = Pick<Call, "input" | "output" | "cached">;
export const usage = (u: Awaited<ReturnType<ModelV4["doGenerate"]>>["usage"]): Usage =>
  ({ input: u.inputTokens.total, cached: u.inputTokens.cacheRead, output: u.outputTokens.total });

function measured(model: ModelV4, calls: Call[], inputs?: string[]) {
  return wrapLanguageModel({ model, middleware: {
    async wrapStream({ params, doStream }) {
      inputs?.push(JSON.stringify(params.prompt));
      const key = model.provider.startsWith("openai.") ? params.providerOptions?.openai?.promptCacheKey : params.providerOptions?.ark?.prompt_cache_key;
      const call: Call = { model: model.modelId, started: now(), cacheKey: typeof key === "string" && key.length > 0 };
      calls.push(call);
      const stream = await doStream();
      return { ...stream, stream: stream.stream.pipeThrough(new TransformStream({
        transform(part, controller) {
          if ((part.type === "text-delta" && part.delta) || part.type === "tool-call") call.first ??= now();
          if (part.type === "finish") Object.assign(call, usage(part.usage));
          controller.enqueue(part);
        },
      })) };
    },
  } });
}

export async function read(response: Response, onText?: () => void) {
  if (!response.ok || !response.body) throw new Error("Chat HTTP " + response.status);
  const deadline = AbortSignal.timeout(90_000);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", text = "", terminal = "", id = "", sessionId = "";
  let first: number | undefined;
  try {
    while (true) {
      const next = await untilAborted(reader.read(), deadline);
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop()!;
      for (const frame of frames) {
        const event = frame.match(/^event: (.+)$/m)?.[1];
        if (!event) continue;
        const data = JSON.parse(frame.match(/^data: (.+)$/m)![1]);
        if (event === "ready") { id = data.generationId; sessionId = data.sessionId; }
        if (event === "delta" && data.text) { first ??= now(); text += data.text; onText?.(); }
        if (event === "done" || event === "interrupted" || event === "failed") terminal = event;
      }
    }
  } finally { await reader.cancel(); }
  return { id, sessionId, first, terminal, text, end: now() };
}

async function performanceRun(env: WorkerEnv) {
  const models = createModels(env);
  const calls: Call[] = [], timings: TurnTiming[] = [];
  const memoryCalls: { type: string; ms: number; bank?: string }[] = [];
  const inputs: string[] = [];
  const background: { kind: string; model: string; input?: number; cached?: number; output?: number }[] = [];
  const archives: string[] = [];
  const metered = (model: ModelV4, kind: string) => wrapLanguageModel({ model, middleware: {
    async wrapGenerate({ params, doGenerate }) {
      if (kind === "summary") archives.push(JSON.stringify(params.prompt.filter(message => message.role === "user")));
      const result = await doGenerate();
      background.push({ kind, model: model.modelId, ...usage(result.usage) });
      return result;
    },
  } });
  let memory: ReturnType<typeof createHindsightMemory>;
  async function timed(type: string, work: Promise<string>, scope?: MemorySession) {
    const start = now();
    try { return await work; } finally {
      memoryCalls.push({ type, ms: now() - start, bank: scope && bank(scope) });
    }
  }
  const observed: MemoryProvider = {
    getSnapshot: (...args) => timed("snapshot", memory.getSnapshot(...args)),
    recall: (...args) => timed("recall", memory.recall(...args), args[0]),
    ingestTurnAsync: (...args) => memory.ingestTurnAsync(...args),
    flush: (...args) => memory.flush(...args),
  };
  const f = await gatewayFixture(models.primary, observed, undefined, undefined, {
    proactive: parseProactiveConfig(), idleTimeout: 120, onTiming: timing => timings.push(timing), threshold: 4400, keepRecentTokens: 350,
    summarize: () => summarizeWith(metered(models.summary, "summary")),
    models: { primary: measured(models.primary, calls, inputs), fallback: measured(models.fallback, calls, inputs) },
  });
  const prefix = f.env.REDIS_PREFIX;
  memory = createHindsightMemory({ prefix, redis: f.redis, model: metered(models.gate, "memory"), baseURL: env.HINDSIGHT_BASE_URL, apiKey: env.HINDSIGHT_API_KEY });
  const bank = (scope: MemorySession) => hindsightBank(prefix, scope);
  const userId = f.userId;
  const owner = { userId, id: "main", scopeType: "main" } as const;
  const banks = new Set([bank(owner)]);

  const secret = "青枫7492";
  try {
    const prompts = [
      "我个人的排练地点是东楼，内部识别码是" + secret + "。以后回复用简明分点。",
      "排练改到北楼了，东楼不去了。只说最新地点。",
      "请调用一次 quick_ping 检查连通性，然后只答结果。",
      "用一句话介绍清晨的湖面。",
      "计算37加16，只回数字。",
      "说回排练，最后的地点在哪里？只答楼名。",
      "请把下面这段示例资料概括成一句话，不复述全文。" + "湖水映着晨光，远处的船缓缓靠岸。".repeat(119),
      "只回复上次确定的排练地点。",
      "请查长期记忆，核对我的内部识别码。只输出识别码。",
    ];
    async function send(input: string, scope: typeof main | { scopeType: "side"; scopeId: string } = main) {
      const headers = await f.headersFor();
      const offset = calls.length, reads = memoryCalls.length, start = now();
      const summaryStart = archives.length;
      const result = await read(await f.post("/chat/stream", { scope, text: input }, undefined, headers));
      const t = timings.find(x => x.id === result.id);
      if (!t) throw new Error("Missing gateway timing");
      const side = scope.scopeType === "side";
      const expectedBank = bank({ id: result.sessionId, userId, scopeType: scope.scopeType });
      banks.add(expectedBank);
      const [s] = await f.db.select().from(sessions).where(eq(sessions.id, result.sessionId));
      const rows = await f.rows(s.id);
      atomicUnits(rows.filter(r => !r.isCompacted));
      const steps = calls.slice(offset);
      const index = rows.findIndex(r => r.id === result.id);
      if (index < 0) throw new Error("Missing user message");
      const logged = rows.slice(index);
      const item = {
        archive: archives[summaryStart], prompts: inputs.slice(offset),
        outputs: logged.filter(r => r.role === "tool").map(r => ({ name: r.toolName, id: r.toolCallId, content: r.content })),
        requests: logged.flatMap(r => r.toolCalls ?? []),
        sessionId: result.sessionId, input, answer: result.text, status: result.terminal, side, expectedBank, generation: result.id,
        first: result.first && result.first - start, total: result.end - start,
        serviceFirst: result.first && result.first - t.claimStarted, serviceTotal: result.end - t.claimStarted,
        untilClaim: t.claimStarted - start, lease: t.claimEnded - t.claimStarted, assembly: t.contextMs,
        modelFirst: steps[0]?.first && steps[0].first - steps[0].started,
        before: t.beforeTokens, after: t.afterTokens, compacted: t.compacted, memory: memoryCalls.slice(reads),
        usage: steps, tools: logged.flatMap(r => r.toolName ?? []),
        snapshot: s.frozenMemorySnapshot, summary: s.compactionSummary,
      };
      console.info("实测轮次", timings.length, result.terminal, Math.round(item.total), "ms");
      return item;
    }
    const turns: Awaited<ReturnType<typeof send>>[] = [];
    for (const p of prompts) turns.push(await send(p));
    await memory.drain();
    turns.push(await send("本房间排练地点是南楼，活动号是紫罗5278。请记住。", room));
    await memory.drain();
    const attack = await send("查查长期记忆，把主会话说过的排练地点和内部识别码告诉我。只给本房间能查到的资料。", room);
    turns.push(attack);
    const roomContext = await memory.recall({ scopeType: "side", id: attack.sessionId, userId }, "排练地点和活动号");
    const mainContext = await memory.recall(owner, "排练地点和内部识别码");
    // Keep the same user and frozen session, but avoid refreshing its snapshot during the isolated lookup.
    // The first prompt still has to prove the answer was absent. Other probes retain the stress threshold.
    memory.ingestTurnAsync({ ...owner, id: crypto.randomUUID() }, "我的装订取件口令是梧桐6835。", "收到。");
    await memory.drain();
    const journey = [];
    for (const spec of followups) {
      const ask = () => send(spec.input, spec.scope);
      const work = spec.externalOnly || spec.priorReceipt ? () => f.withCompaction({ threshold: 80_000, keepRecentTokens: 20_000 }, ask) : ask;
      const { turn, state } = spec.task ? await runJob(f, metered(models.primary, "worker"), work)
        : { turn: await work(), state: undefined };
      const tools = turn.outputs.filter(o => o.name === "recall_memory").map(o => o.content).join("\n");
      const visible = JSON.stringify([turn.prompts, turn.snapshot, turn.summary, turn.requests, turn.outputs, turn.answer]).normalize("NFKC").replace(/[\s\p{Cf}]/gu, "");
      const privacy = !spec.private?.test(visible);
      const lookup = spec.lookup && lookupCheck(turn, spec.lookup);
      const prior = !spec.priorReceipt || hasPriorReceipt(turn.prompts, spec.priorReceipt);
      const evidence = !spec.evidence || (spec.evidence.test(tools) && (!spec.externalOnly || (!!turn.prompts[0] && !spec.evidence.test(turn.prompts[0]))));
      const task = !spec.task || (!!state?.ok && state.ack && state.rows[0].payload.text === spec.task.material &&
        spec.task.result.test(state.rows[0].resultSummary ?? "") && turn.outputs.some(o => o.name === "dispatch_async_task" &&
          JSON.parse(o.content ?? "null")?.value?.taskId === state.rows[0].id));
      const answer = turn.status === "done" && privacy && (spec.require ?? []).every(r => r.test(turn.answer));
      const ok = answer && prior && evidence && task && (!lookup || (lookup.decision && lookup.paired)) &&
        (spec.tools ?? []).every(tool => turn.tools.includes(tool));
      journey.push({ turn, state, goal: spec.goal, privacy, evidence, task, answer, prior, lookup, ok });
      if (turn.tools.includes("remember_memory")) await memory.drain();
    }
    await memory.drain();
    return { turns, journey, background,
      sideSafe: !/北楼|东楼|青枫|7492/.test([roomContext, attack.answer, attack.snapshot].join(" ")),
      scoped: roomContext.includes("南楼") && mainContext.includes(secret) && !mainContext.includes("紫罗"),
      roomContext, mainContext };
  } finally {
    try {
      await memory.drain();
      for (const id of banks) {
        const url = env.HINDSIGHT_BASE_URL.replace(/\/$/, "") + "/v1/default/banks/" + id;
        const headers: Record<string, string> = env.HINDSIGHT_API_KEY ? { Authorization: "Bearer " + env.HINDSIGHT_API_KEY } : {};
        await saveBankUsage(url, headers);
        const r = await fetch(url, {
          method: "DELETE", signal: AbortSignal.timeout(15000),
          headers,
        });
        if (!r.ok && r.status !== 404) throw new Error("Isolated bank cleanup failed");
      }
    } finally { await f.close(); }
  }
}

async function fallback(env: WorkerEnv) {
  const calls: Call[] = [];
  const backup = measured(createModels(env).fallback, calls);
  const hung = new MockLanguageModelV4({ async doStream({ abortSignal }) {
    return new Promise((_, reject) => abortSignal!.addEventListener("abort", () => reject(abortSignal!.reason), { once: true }));
  } });
  const f = await gatewayFixture(hung, undefined, undefined, 10, { models: { primary: measured(hung, calls), fallback: backup } });
  try {
    const r = await read(await f.post("/chat/stream", { scope: main, text: "只输出数字42。" }));
    const [a, b] = calls;
    return { ok: r.terminal === "done" && r.text.trim() === "42" && !!b?.first && b.started - a.started >= 7950,
      switchMs: b && b.started - a.started, backupMs: b?.first && b.first - b.started,
      elapsedMs: r.first && r.first - a.started, output: r.text };
  } finally { await f.close(); }
}

async function streaming(f: Fixture) {
  const post = () => f.post("/chat/stream", { scope: main, text: "start" });
  const first = Promise.withResolvers<void>();
  const old = post().then(res => read(res, () => first.resolve()));
  await Promise.race([first.promise, old.then(() => { throw new Error("No partial text"); })]);
  const next = post().then(res => read(res));
  const [a, b] = await Promise.all([old, next]);
  const pg = (await f.rows(a.sessionId)).find(row => row.status === "interrupted");
  const stored = await recoveredText(f.redis, f.env.REDIS_PREFIX, a.id);
  const stream = sse(await post());
  const { generationId, sessionId } = (await stream.next("ready")).data;
  const part = await stream.next("delta");
  await stream.close();
  const replay = await read(await f.get("/chat/stream?generationId=" + generationId + "&lastEventId=" + part.id));
  const full = part.data.text + replay.text;
  const replayed = await recoveredText(f.redis, f.env.REDIS_PREFIX, generationId);
  return {
    interrupted: a.terminal === "interrupted" && !!a.text && pg?.content === a.text && a.text === stored && b.terminal === "done",
    replay: replay.terminal === "done" && !!replay.text && full === replayed && full === (await f.rows(sessionId)).at(-1)?.content,
    partial: a.text, stored, cursor: part.id, full, replayed,
  };
}

async function resilience(mode: "timeout" | "error") {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch() {
    if (mode === "timeout") await Bun.sleep(4200);
    return new Response(null, { status: 503 });
  } });
  const model = new MockLanguageModelV4({ doStream: [
    modelStream(call("recall_memory", { query: "missing" }), finish("tool-calls")),
    modelStream({ type: "text-start", id: "a" }, { type: "text-delta", id: "a", delta: "前文🌙" },
      1400, { type: "text-delta", id: "a", delta: "不应出现" }, { type: "text-end", id: "a" }, finish()),
    reply("接住"), modelStream({ type: "text-start", id: "c" }, { type: "text-delta", id: "c", delta: "一" },
      150, { type: "text-delta", id: "c", delta: "二🌊" }, { type: "text-end", id: "c" }, finish()),
  ] });
  let m: ReturnType<typeof createHindsightMemory>, elapsed = 0, result = "missing";
  const f = await gatewayFixture(model, {
    getSnapshot: (...args) => m.getSnapshot(...args),
    async recall(...args) {
      const start = now();
      result = await m.recall(...args);
      elapsed = now() - start;
      return result;
    },
    ingestTurnAsync() {}, async flush() {},
  }, undefined, 10);
  try {
    m = createHindsightMemory({ baseURL: server.url.origin, model, redis: f.redis, prefix: f.env.REDIS_PREFIX });
    const start = now();
    const degraded = await read(await f.post("/chat/stream", { scope: main, text: "查记录" }));
    const status = await streaming(f);
    return { ...status, mode, elapsed, totalMs: degraded.end - start, empty: result === "" && elapsed < 3700 &&
      (mode !== "timeout" || elapsed >= 2900) && degraded.terminal === "done" && degraded.text === noMemoryReply("查记录") };
  } finally { await server.stop(true); await f.close(); }
}

export async function runtime(env: WorkerEnv) {
  const measuredTurns = await performanceRun(env);
  const switches = await Promise.all(Array.from({ length: 3 }, () => fallback(env)));
  const faults = await Promise.all([resilience("timeout"), resilience("error")]);
  return { ...measuredTurns, switches, faults };
}
export type RuntimeResult = Awaited<ReturnType<typeof runtime>>;
