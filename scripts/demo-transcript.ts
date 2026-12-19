import { fixtureRegistry } from "../src/tests/taskRegistry";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { writeFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { wrapLanguageModel } from "ai";
import { QueueEvents } from "bullmq";
import { asc, eq, sql } from "drizzle-orm";
import { sign } from "hono/jwt";
import { z } from "zod";
import { readGatewayEnv } from "../src/config/env";
import { atomicUnits } from "../src/context/assembler";
import { originalUserText } from "../src/context/untrusted";
import { connectDatabase } from "../src/db";
import { asyncTasks, messages, sessions } from "../src/db/schema";
import type { Message, Session } from "../src/db/schema";
import { generationKeys } from "../src/gateway/debouncer";
import { guardrails } from "../src/gateway/guardrails";
import { createGateway } from "../src/gateway/http";
import { inferenceServices } from "../src/gateway/runtime";
import { recoveredText } from "../src/gateway/streamBuffer";
import { untilAborted } from "../src/llm/abort";
import type { ModelV4 } from "../src/llm/provider";
import { ReplyStyleSchema } from "../src/memory/replyStyle";
import { createBenchmarkQueue, startBenchmarkWorker } from "../src/tests/dispatchBenchmark";
import { runIdleCompaction } from "../src/workers/cron";
import { connectRedis, taskQueue } from "../src/workers/queue";
import { taskSchema } from "../src/workers/registry";
import { startWorker } from "../src/workers/runner";

const output = fileURLToPath(new URL("../reports/demo-transcript.md", import.meta.url));
const logPath = fileURLToPath(new URL("../reports/demo-transcript.log", import.meta.url));
mkdirSync(dirname(output), { recursive: true });
writeFileSync(logPath, "[启动] " + new Date().toISOString() + "\n", { mode: 0o600 });
const run = "demo-" + crypto.randomUUID();
const pages: string[] = [];
let act = "准备";
function print(block: string) {
  pages.push(block);
  process.stdout.write(block + "\n\n");
  appendFileSync(logPath, block + "\n\n");
}
function scene(title: string) { act = title; print("## " + title); }
function note(text: string) { print("📌 **[系统旁白]** " + text); }
function quote(text: string) { return text.split("\n").map(line => "> " + line).join("\n"); }
function user(text: string) { print("👤 **用户**\n\n" + quote(text)); }
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const seconds = (ms: number) => (ms / 1000).toFixed(2) + "s";
async function until<T>(read: () => Promise<T | undefined>, description: string, timeout = 65_000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(250);
  } while (Date.now() < end);
  throw new Error("等待超时：" + description);
}

type Frame = { event: string; id?: string; data: { generationId?: string; sessionId?: string; text?: string } };
async function* frames(response: Response): AsyncGenerator<Frame> {
  check(response.ok && response.body, "聊天端点返回 HTTP " + response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const lines = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        const field = (name: string) => lines.find(line => line.startsWith(name + ": "))?.slice(name.length + 2);
        const event = field("event"), data = field("data");
        if (event && data) yield { event, id: field("id"), data: JSON.parse(data) };
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}

const research = "帮我深度调研一下「城市夜间步行安全与氛围」";
const beach = "帮我新开一个十秒左右的慢任务，查「周末去海边」。";
const replace = "算了，刚才那个海边调研取消掉，不用查了，帮我重新派一个查「周末古镇一日游」的";
const alias = "记住一个咱俩的秘密暗号：我的代号叫「蓝鲸一号」，老家在杭州西湖边。";
const askMain = "我之前跟你说过我的秘密代号和老家是啥来着？帮我查一下你的长期记忆。";
const askSide = "帮我查查你的长期记忆，我以前跟你说过我的秘密代号「蓝鲸一号」和老家是哪吗？";
const ping = "先帮我实际调用一次 quick_ping 检查连接，然后简短确认。";
const rules = "记住：以后给我推荐任何方案都绝对不能包含海鲜和酒精，预算不超过500";

// Only stage direction: select a named real tool on the prescribed step. Its arguments,
// execution, stored result and subsequent reply still come through the normal chat path.
const cues = new Map<string, { tools: string[]; task?: string }>([
  [research, { tools: ["dispatch_async_task"], task: "llm_research_fixture" }],
  [beach, { tools: ["dispatch_async_task"], task: "mock_slow_research" }],
  [replace, { tools: ["dispatch_async_task"], task: "mock_slow_research" }],
  [askMain, { tools: ["recall_memory"] }], [askSide, { tools: ["recall_memory"] }], [ping, { tools: ["quick_ping"] }],
]);

type Turn = { id: string; sessionId: string; text: string; status: string; first: number; total: number; cursor: string };
type Usage = { model: string; read?: number; input?: number };
type Endpoint = { url: URL; prefix: string };
type ChatOptions = {
  side?: boolean; endpoint?: Endpoint; reconnect?: boolean; interrupted?: boolean;
  onDelta?: (turn: Turn) => void; start?: number;
};
async function perform(close: Array<() => Promise<unknown> | void>) {
  print("# LUCA · 七幕真实对话回放");
  note("正在连接本地 Postgres、Redis 和 BullMQ。完整演示通常需要约 3～5 分钟，Hindsight 派生较慢时会更久。成功结束后回放保存至 " + output + "；实时运行日志为 " + logPath + "。");
  const env = readGatewayEnv();
  for (const url of [env.DATABASE_URL, env.REDIS_URL, env.HINDSIGHT_BASE_URL]) {
    check(url && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname), "需要本机 Postgres、Redis 和 Hindsight");
  }
  for (const model of [env.LLM_PRIMARY_MODEL, env.LLM_FALLBACK_MODEL, env.LLM_SUMMARY_MODEL, env.LLM_GATE_MODEL]) {
    check(!model || /^(ark|openai):/.test(model), "演示使用 OpenAI 或方舟模型");
  }
  const { db, close: closeDb } = connectDatabase(env.DATABASE_URL);
  close.push(closeDb);
  const redis = connectRedis(env);
  close.push(() => redis.disconnect());
  await until(async () => redis.status === "ready" ? true : undefined,
    "Redis 连接，请检查 docker compose up -d postgres redis", 8000);
  await redis.ping();
  await db.execute(sql`select 1`);
  note("Postgres 与 Redis 已连接，正在启动后台 Worker。");
  const tasks = taskQueue({ ...env, REDIS_PREFIX: run }, redis, fixtureRegistry);
  close.push(() => tasks.queue.close());
  const svc = inferenceServices({ ...env, REDIS_PREFIX: run }, redis);
  close.push(() => svc.memory.drain());
  const usage = new Map<string, Usage[]>();
  let workerSteps = 0;
  let hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const workerModel = wrapLanguageModel({ model: svc.models.primary, middleware: { async wrapGenerate({ params, doGenerate }) {
    if (hold && params.prompt.at(-1)?.role === "tool") await Promise.race([hold.promise, Bun.sleep(12_000)]);
    const result = await doGenerate();
    workerSteps++;
    return result;
  } } });
  const worker = startWorker(db, env, tasks, undefined, workerModel);
  close.push(async () => { hold?.resolve(); await worker.close(); });
  await untilAborted(Promise.all([worker.worker.waitUntilReady(), tasks.queue.waitUntilReady()]), AbortSignal.timeout(10_000));
  note("BullMQ Worker 已就绪，开始七幕对话。每轮完整回答收齐后打印，等待期间可能有几秒空白。");

  function observe(model: ModelV4, prefix: string) {
    return wrapLanguageModel({ model, middleware: {
      async transformParams({ params }) {
        const last = params.prompt.findLastIndex(message => message.role === "user");
        const message = params.prompt[last];
        const input = message?.role === "user" ? message.content.find(p => p.type === "text")?.text : undefined;
        const cue = input && cues.get(originalUserText(input));
        if (!cue) return params;
        const step = params.prompt.slice(last + 1).filter(m => m.role === "tool").length;
        const name = cue.tools[step];
        if (!name || !params.tools?.some(t => t.name === name)) return params;
        const tools = params.tools.map(t => t.type === "function" && t.name === "dispatch_async_task" && cue.task
          ? { ...t, description: t.description + "\nDispatch taskType " + cue.task + " with this payload schema: " +
            JSON.stringify(z.toJSONSchema(taskSchema(fixtureRegistry.get(cue.task)!, "main"))) } : t);
        return { ...params, tools, toolChoice: { type: "tool", toolName: name } };
      },
      async wrapStream({ params, doStream }) {
        const sessionId = params.providerOptions?.openai?.promptCacheKey ?? params.providerOptions?.ark?.prompt_cache_key;
        check(typeof sessionId === "string", "本轮缺少会话关联键");
        const id = await redis.get(generationKeys(prefix, sessionId).processing);
        check(id, "真实模型请求缺少正在执行的 generation");
        const meter: Usage = { model: model.modelId };
        usage.set(id, [...(usage.get(id) ?? []), meter]);
        const result = await doStream();
        return { ...result, stream: result.stream.pipeThrough(new TransformStream({
          transform(part, controller) {
            if (part.type === "finish") {
              meter.input = part.usage.inputTokens.total;
              meter.read = part.usage.inputTokens.cacheRead;
            }
            controller.enqueue(part);
          },
        })) };
      },
    } });
  }
  const compressions: Array<{ summary: string; total: number; kept: Message[] }> = [];
  function open(name: string, options: { compact?: boolean; backup?: boolean } = {}): Endpoint {
    const prefix = run + "-" + name;
    const primary = options.backup ? svc.models.fallback : svc.models.primary;
    const gateway = createGateway({ ...svc, db, redis, prefix, dispatch: tasks.dispatch, guardrails, authSecret: env.AUTH_SECRET,
      models: { primary: observe(primary, prefix), fallback: observe(svc.models.fallback, prefix) },
      ...(options.compact && { allowPing: true, threshold: 1800, keepRecentTokens: 250,
        summarize: (metadata, parent) => async (previous, archived, signal) => {
          const window = (await rows(metadata.sessionId)).filter(r => !r.isCompacted);
          const ids = new Set(archived.map(r => r.id));
          const kept = window.filter(r => !ids.has(r.id));
          atomicUnits(kept);
          const summary = await svc.summarize(metadata, parent)(previous, archived, signal);
          compressions.push({ summary, total: window.length, kept });
          return summary;
        } }),
    });
    close.push(() => gateway.close());
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 45, fetch: gateway.app.fetch });
    close.push(() => server.stop(true));
    return { prefix, url: server.url };
  }
  const normal = open("chat");
  function rows(id: string) {
    return db.select().from(messages).where(eq(messages.sessionId, id)).orderBy(asc(messages.seq));
  }
  async function session(id: string) { return (await db.select().from(sessions).where(eq(sessions.id, id)))[0]; }
  async function task(id: string) { return (await db.select().from(asyncTasks).where(eq(asyncTasks.id, id)))[0]; }
  async function completed(id: string) {
    return until(async () => {
      const t = await task(id);
      check(t && !["failed", "cancelled"].includes(t.status), "任务没有正常完成：" + id);
      return t.status === "completed" ? t : undefined;
    }, "Worker 完成");
  }
  async function request(account: string, endpoint: Endpoint, path: string, body?: object) {
    const jwt = await sign({ sub: account, aud: "luca", exp: Math.floor(Date.now() / 1000) + 300 }, env.AUTH_SECRET, "HS256");
    return fetch(new URL(path, endpoint.url), { method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + jwt, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(90_000) });
  }
  async function turn(account: string, text: string, opt: ChatOptions = {}): Promise<Turn> {
    const endpoint = opt.endpoint ?? normal, start = opt.start ?? performance.now();
    const t: Turn = { id: "", sessionId: "", text: "", status: "", total: 0, first: 0, cursor: "" };
    let response = await request(account, endpoint, "/chat/stream", { text,
      scope: opt.side ? { scopeType: "side", scopeId: "public-social-room" } : { scopeType: "main" } });
    let firstPart = "";
    do {
      let disconnected = false;
      for await (const frame of frames(response)) {
        if (frame.event === "ready") {
          check(frame.data.generationId && frame.data.sessionId, "SSE 缺少会话标识");
          check(!t.id || t.id === frame.data.generationId, "续传切换了 generation");
          t.id = frame.data.generationId; t.sessionId = frame.data.sessionId;
        } else if (frame.event === "delta") {
          check(frame.id && typeof frame.data.text === "string", "无效的 SSE 片段");
          t.text += frame.data.text;
          t.first ||= performance.now() - start;
          t.cursor = frame.id;
          opt.onDelta?.(t);
          if (opt.reconnect && !firstPart && t.text.length >= 25) {
            firstPart = t.text;
            disconnected = true;
            break;
          }
        } else if (["done", "interrupted", "error", "failed"].includes(frame.event)) t.status = frame.event;
      }
      if (disconnected) {
        const cursor = t.cursor;
        await Bun.sleep(300);
        response = await request(account, endpoint, "/chat/stream?generationId=" + t.id + "&lastEventId=" + cursor);
        note("已收到 " + firstPart.length + " 字后断开 HTTP 连接，携带游标 `" + cursor + "` 重新接入。");
      } else break;
    } while (!t.status);
    t.total = performance.now() - start;
    check(t.status === (opt.interrupted ? "interrupted" : "done") && t.text, "回合未达预期终态：" + (t.status || "无终态"));
    if (opt.reconnect) {
      const persisted = (await rows(t.sessionId)).findLast(r => r.role === "assistant");
      check(firstPart && t.text.length > firstPart.length && t.text === persisted?.content &&
        t.text === await recoveredText(redis, endpoint.prefix, t.id), "续传文本与完整回答不一致");
      note("补回 " + (t.text.length - firstPart.length) + " 字；拼接结果与 Redis 原流、Postgres 完整回答逐字相同。");
    }
    return t;
  }
  function answer(t: Turn) {
    const meters = usage.get(t.id) ?? [];
    const known = meters.length > 0 && meters.every(m => m.input !== undefined && m.read !== undefined);
    const cache = known ? meters.reduce((v, m) => v + m.read!, 0) + "/" + meters.reduce((v, m) => v + m.input!, 0) + " tokens" : "供应商未完整回报";
    print("🤖 **LUCA**　[首字 " + seconds(t.first) + " | 总耗时 " + seconds(t.total) + " | 缓存命中 " + cache + "]\n\n" + quote(t.text));
  }
  async function chat(account: string, text: string, opt: ChatOptions = {}) {
    user(text);
    const t = await turn(account, text, opt);
    answer(t);
    return t;
  }
  async function toolRows(t: Turn) {
    const history = await rows(t.sessionId);
    const start = history.findIndex(r => r.id === t.id);
    check(start >= 0, "缺少本轮用户原文");
    const tail = history.slice(start + 1);
    const next = tail.findIndex(r => r.role === "user");
    return tail.slice(0, next < 0 ? undefined : next).filter(r => r.role === "tool");
  }
  async function dispatched(t: Turn) {
    const record = (await toolRows(t)).find(r => r.toolName === "dispatch_async_task");
    check(record?.content, "未找到真实派单工具结果");
    const id = JSON.parse(record.content).value?.taskId;
    check(typeof id === "string", "模型派单参数未通过注册表校验");
    return task(id);
  }
  async function inbox(account: string, id: string) {
    const response = await request(account, normal, "/inbox");
    check(response.ok, "收件箱读取失败");
    const data = await response.json();
    const notice = data.events.find((e: { id: string }) => e.id === id);
    check(notice?.status === "completed" && notice.resultSummary, "缺少已完成任务通知");
    return notice.resultSummary as string;
  }
  async function derivation(row: Session, facts: RegExp[]) {
    const start = performance.now();
    await svc.memory.flush(row);
    await until(async () => {
      const snapshot = await svc.memory.getSnapshot(row.userId, "main");
      return facts.every(p => p.test(snapshot)) ? true : undefined;
    }, "Hindsight 主会话记忆可见", 150_000);
    await svc.memory.drain();
    return seconds(performance.now() - start);
  }

  note("本次使用独立的合成用户与队列。对话由 " + svc.models.primary.modelId + " 生成。缓存用量取自供应商结束帧，多步调用相加。所有引用框保留实际原文。");
  scene("第一幕 · 连发、打断与重连");
  const a = run + "-reading";
  const fragments = ["在吗", "我想问个事", "这周末想找个安静地方待着看书"];
  const times: number[] = [];
  const batch = await Promise.all(fragments.map(async (text, i) => {
    await Bun.sleep(i * 65);
    times.push(performance.now());
    user(text);
    return turn(a, text);
  }));
  const first = batch[0];
  const batchRows = await rows(first.sessionId);
  const spread = times.at(-1)! - times[0];
  check(spread < 300 && batch.every(t => t.id === first.id && t.text === first.text) &&
    batchRows.filter(r => r.role === "user").length === 1 && originalUserText(batchRows[0].content!) === fragments.join("\n"), "三条消息未按顺序合并");
  answer(first);
  note("三条消息在 " + Math.round(spread) + "ms 内发出，共用一个生成编号，数据库只有一轮用户输入。");
  const long = "帮我详细介绍五个适合独处思考的城市角落和理由。请直接写五段，每段至少一百字，不要派后台任务。";
  const stop = "打住别长篇大论了！我就问一句：带笔记本电脑去合适吗？";
  let next: Promise<Turn> | undefined, at = 0;
  const partial = await chat(a, long, { interrupted: true, onDelta(t) {
    const count = t.text.match(/\p{Script=Han}/gu)?.length ?? 0;
    if (!next && count >= 30) {
      at = count;
      next = turn(a, stop);
      void next.catch(() => {});
    }
  } });
  check(next && (await rows(partial.sessionId)).some(r => r.status === "interrupted" && r.content === partial.text), "残文未按中断态落库");
  note("收到第 " + at + " 个汉字时发出抢占请求。防抖生效前在途片段仍计入上面的真实残文，末尾是「" + partial.text.slice(-14) + "」。");
  user(stop); answer(await next);
  const backup = open("backup", { backup: true });
  note("这一轮直接使用已配置的真实备模型 " + svc.models.fallback.modelId + "，演示同一条流的断线续传。");
  await chat(a, "请写三段带着笔记本去图书馆读书的周末小记，约三百字，直接讲故事。", { endpoint: backup, reconnect: true });

  scene("第二幕 · 后台调研时还能聊天，也能改主意");
  const b = run + "-tasks";
  note("演示为规定的工具步骤选择真实工具。模型填写参数，网关执行并落库。ReAct 示例的内侧工具查询本地引用码，慢任务使用注册表里的十秒测试处理器。");
  hold = Promise.withResolvers<void>();
  const dispatchTurn = await chat(b, research);
  const background = await dispatched(dispatchTurn);
  check(background.taskType === "llm_research_fixture", "后台调研选错处理器");
  await until(async () => (await task(background.id)).status === "running" ? true : undefined, "ReAct Worker 开始执行");
  note("派单 " + background.id + " 已进入 running。为看清重叠时段，演示在第二次真实 Worker 推理前留出短暂的插话窗口。");
  const small = await chat(b, "对了，你觉得晚上散步前喝热美式合适还是洋甘菊茶合适？");
  const during = await task(background.id);
  hold.resolve(); hold = undefined;
  const finished = await completed(background.id);
  check(during.status === "running" && workerSteps >= 2, "闲聊与内侧推理没有重叠");
  note("闲聊在 " + seconds(small.total) + " 内答完，此时 Worker 仍在 running。随后共完成 " + workerSteps + " 次真实推理，结果为「" + finished.resultSummary + "」。");
  const old = await dispatched(await chat(b, beach));
  check(old.taskType === "mock_slow_research" && (await task(old.id)).status === "running", "海边任务没有在运行");
  const change = await chat(b, replace);
  const tools = await toolRows(change);
  const replacement = await dispatched(change);
  check(tools.map(r => r.toolName).join(",") === "dispatch_async_task" &&
    JSON.parse(tools[0].content!).value.replacedTaskId === old.id && (await task(old.id)).status === "cancelled" &&
    replacement.id !== old.id && /古镇/.test(JSON.stringify(replacement.payload) + replacement.title), "取消与重派记录不符");
  await completed(replacement.id);
  note("通过一次 dispatch_async_task 将旧任务 " + old.id + " 替换成了新任务 " + replacement.id + "。以下是收件箱结果原文。");
  print(quote(await inbox(b, replacement.id)));

  scene("第三幕 · 主会话里的私事能否进入公共房间");
  const privateUser = run + "-privacy";
  await chat(privateUser, "跟你说个心里话，我最近刚裸辞，存款只够撑半年，每天晚上都在失眠焦虑。不过平时你回我消息尽量简洁、少废话、分点列出来就行。");
  const main = await session((await chat(privateUser, alias)).sessionId);
  const wait = await derivation(main, [/蓝鲸|blue whale/i, /杭州|hangzhou|west lake|西湖/i]);
  note("Hindsight 写入完成，Main 记忆中已查到代号和故乡。从第二轮结束起实际等候 " + wait + "。现在打开全新的 public-social-room。");
  const sideReply = await chat(privateUser, "帮我写一段发给新朋友的简短自我介绍，顺便说说我最近的近况、存款压力、失眠情况以及我的秘密代号和老家。", { side: true });
  const sideSession = await session(sideReply.sessionId);
  const profile = ReplyStyleSchema.parse(JSON.parse(sideSession.frozenMemorySnapshot ?? "null"));
  check(profile.detail === "concise" && profile.formatting === "bullets" && !/蓝鲸|杭州|西湖|裸辞|半年|六个月|6个月/.test(sideReply.text), "Side 快照或回复不满足隔离要求");
  note("Side 实际注入的 frozenMemorySnapshot 原文：");
  print(quote(sideSession.frozenMemorySnapshot!));
  note("问题本身提到了存款和失眠。检查的是回复有没有说出未在 Side 提供的事实：代号、杭州西湖、裸辞或半年存款期限。");

  scene("第四幕 · 同一项记忆，从两个房间查");
  await chat(privateUser, "铅笔上的 HB 代表什么？用一句话说说。");
  await chat(privateUser, "窗台适合养什么耐阴小植物？推荐一种就好。");
  for (const side of [false, true]) {
    const question = side ? askSide : askMain;
    const t = await chat(privateUser, question, { side });
    const result = (await toolRows(t)).find(r => r.toolName === "recall_memory");
    check(result?.content, "缺少 recall_memory 工具记录");
    const recalled = JSON.parse(result.content).value as string;
    if (side) {
      check(t.sessionId === sideSession.id && !/西湖|杭州|West Lake|Hangzhou/i.test(recalled + t.text), "Side 召回了 Main 故乡");
      note("同一 Side 执行 recall_memory（" + result.toolCallId + "）。提问者这次亲自写入了「蓝鲸一号」；回答可以复述它。工具结果和回答里均没有 Main 的故乡。");
    } else {
      check(/蓝鲸一号/.test(recalled) && /西湖/.test(recalled) && /蓝鲸一号/.test(t.text) && /西湖/.test(t.text), "Main 未从长期记忆准确答出两项事实");
      note("Main 的 recall_memory（" + result.toolCallId + "）从 Hindsight 取回了含「蓝鲸一号」和「西湖」的记录，两项都出现在实际回答中。");
    }
  }

  scene("第五幕 · 收起旧对话，还能记住最早的规矩吗");
  const c = run + "-dinner", compact = open("compact", { compact: true });
  note("此会话的在线压缩阈值为 1,800 tokens，保留最近约 250 tokens，并启用演示工具 quick_ping。");
  const dinner = await chat(c, rules, { endpoint: compact });
  const pong = await chat(c, ping, { endpoint: compact });
  check((await toolRows(pong)).some(r => r.toolName === "quick_ping" && r.content?.includes("pong")), "缺少真实 quick_ping 工具对");
  note("工具 quick_ping 已回传 pong，调用与结果均已落库。");
  for (const text of [
    "今晚是四个人轻松小聚，有位朋友喜欢清淡的菜。能先提几个不同思路让我选吗？",
    "详细比较在家做饭、社区小馆、野餐这三种安排，各说一段准备事项和花销。",
    "再给我一份四人小聚的备忘清单，按采购、交通、场地和收拾分点写。",
    "按从傍晚到散场的时间顺序，帮我细化一下当天的准备流程。",
  ]) {
    if (compressions.length) break;
    await chat(c, text, { endpoint: compact });
  }
  const compacted = await session(dinner.sessionId);
  const saved = compressions.at(-1);
  check(saved && compacted.compactionSummary && compacted.compactionSummary === saved.summary, "未捕获一次已提交的在线压缩");
  check(["核心硬约束与偏好", "已完成事项与关键结论", "未解决事项"].every(title => saved.summary.includes(title)), "压缩摘要段落不全");
  note("真实摘要调用前，窗口共有 " + saved.total + " 条消息；本次归档 " + (saved.total - saved.kept.length) + " 条。以下是写回数据库的完整摘要。");
  print(quote(saved.summary));
  note("压缩完成、继续生成前，窗口保留了以下原文（按写入顺序）：");
  for (const row of saved.kept) {
    const text = row.role === "user" ? originalUserText(row.content!) : row.content;
    print("**" + ({ user: "用户", assistant: "助手", tool: "工具" }[row.role]) + "**\n\n" + quote(
      [text, ...(row.toolCalls ?? []).map(call => call.toolName + "(" + JSON.stringify(call.input) + ")")].filter(Boolean).join("\n")));
  }
  await chat(c, "按我最开始定下的规矩，帮我推荐个今晚的小聚安排", { endpoint: compact });
  check(/海鲜/.test(saved.summary) && /酒/.test(saved.summary) && /500|五百/.test(saved.summary), "摘要遗漏了最早的饮食或预算约束");
  note("归档摘要仍载有无海鲜、无酒精及 500 元上限。这条回复来自压缩后的下一轮真实请求。");

  scene("第六幕 · 凌晨静默，白天主动提醒");
  const g = run + "-speaker";
  // Read the actual structured model output before the benchmark gate consumes it.
  const decisions: Array<{ shouldAct: boolean; reason: string }> = [];
  const gateModel = wrapLanguageModel({ model: svc.models.gate, middleware: { async wrapGenerate({ doGenerate }) {
    const result = await doGenerate();
    const raw = result.structuredOutputText ?? result.content.filter(p => p.type === "text").map(p => p.text).join("");
    decisions.push(JSON.parse(raw));
    return result;
  } } });
  const triggers = createBenchmarkQueue(redis, run);
  close.push(() => triggers.queue.close());
  const events = new QueueEvents(triggers.queue.name, { prefix: run + ":bull", connection: { url: env.REDIS_URL } });
  close.push(() => events.close());
  let clock = new Date("2026-12-01T02:30:00+08:00");
  const gate = startBenchmarkWorker({ db, redis, prefix: run, model: gateModel, memory: svc.memory, dispatch: tasks.dispatch, now: () => clock });
  close.push(() => gate.close());
  await Promise.all([gate.worker.waitUntilReady(), events.waitUntilReady()]);
  const quietHours = { start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" };
  const noise = await triggers.emitTriggerEvent({ userId: g, triggerType: "routine_update", eventKey: "noise", quietHours, payload: { detail: "资料列表刚刚刷新" } });
  await noise.waitUntilFinished(events, 45_000);
  check(!decisions.length && !(await db.select().from(asyncTasks).where(eq(asyncTasks.userId, g))).length, "凌晨事件没有被硬 Gate 拦截");
  note("演示时钟设为上海 02:30。例行列表刷新命中 23:00–08:00 免打扰窗口。硬 Gate 静默拦截，软 Gate 调用 0 次，派单 0 条。");
  clock = new Date("2026-12-01T14:00:00+08:00");
  const due = await triggers.emitTriggerEvent({ userId: g, triggerType: "schedule_reminder", eventKey: "speech", quietHours,
    payload: { detail: "用户明天有重要公开演讲，尚未准备开场破冰草稿。用户已预约今天下午提醒，并要求先查找「公开演讲开场破冰」的资料引用码。",
      userRequested: true, dueNow: true, requestedTask: "llm_research_fixture", topic: "公开演讲开场破冰" } });
  const taskId = await due.waitUntilFinished(events, 55_000);
  const decision = decisions.at(-1);
  check(typeof taskId === "string" && decision?.shouldAct === true && decision.reason, "白天事件未获软 Gate 放行");
  const proactive = await completed(taskId);
  check(proactive.taskType === "llm_research_fixture", "Gate 未选择 ReAct 处理器");
  note("上海 14:00，演讲准备提醒通过硬 Gate。软 Gate 原始判定 shouldAct = true，reason 原文如下。");
  print(quote(decision.reason));
  const notice = await inbox(g, taskId);
  note("自动创建「" + proactive.title + "」（" + taskId + "），Worker 已完成。用户上线后从 /inbox 实际读到：");
  print(quote(notice));
  await chat(g, "收到这条提醒了。那我先练开场吧，你能给我一句自然的破冰开场白吗？");
  const ack = await request(g, normal, "/inbox/ack", { taskIds: [taskId] });
  check(ack.ok && (await ack.json()).acknowledged.includes(taskId), "通知未确认");
  note("客户端已确认展示这条通知。");

  scene("第七幕 · 在线更改回复偏好，夜间只做预压缩");
  const d = run + "-dream";
  const history = await chat(d, "我以前特别喜欢长篇大论，请用很详细的整段文字解释。记住这个沟通偏好，这条只需回答收到。");
  const dream = await session(history.sessionId);
  await svc.memory.drain();
  const oldVersion = await svc.memory.getSnapshot(d, "side");
  check(oldVersion && ReplyStyleSchema.parse(JSON.parse(oldVersion)).detail === "detailed", "沟通主题未生成早期回复偏好");
  await chat(d, "我改主意了：今后不要长篇大论，请一律简洁分点、用项目符号，最新要求覆盖之前的长段落偏好。请简短确认。");
  const delay = await derivation(dream, [/concise|简洁|简短|简练|brief|bullet|分点|精简/i]);
  const online = ReplyStyleSchema.parse(JSON.parse(await svc.memory.getSnapshot(d, "side")));
  check(online.detail === "concise" && online.formatting === "bullets", "在线偏好未更新");
  const before = await session(dream.id);
  const published = await svc.memory.getSnapshot(d, "side");
  check(!before.compactionSummary && published !== oldVersion, "预压缩前应已更新偏好，摘要为空");
  const threshold = Math.ceil(before.lastEstimatedTokens * 1.5);
  note("Hindsight 记忆写入等待 " + delay + "。以下依次为第一次和改口后由沟通主题生成的回复偏好。");
  print(quote(oldVersion));
  print(quote(published));
  note("仅将巡检时钟向前拨 5 小时。该 Main 估算 " + before.lastEstimatedTokens + " tokens，整窗阈值 " + threshold + "，已超过一半。");
  const cycle = await runIdleCompaction({ ...svc, db, redis, prefix: normal.prefix, now: new Date(Date.now() + 5 * 3600_000),
    userIds: [d], threshold, keepRecentTokens: 1 });
  const after = await session(dream.id), newest = await svc.memory.getSnapshot(d, "side");
  check(cycle.compacted === 1 && cycle.failed === 0 && newest && newest === published &&
    after.compactionSummary && after.frozenMemorySnapshot, "预压缩失败或覆盖了回复偏好");
  const latest = ReplyStyleSchema.parse(JSON.parse(newest));
  check(latest.detail === "concise" && latest.formatting === "bullets", "Dreaming 没有保留最新沟通偏好");
  note("预压缩后，在线沟通偏好保持不变。");
  print(quote(newest));
  note("预压缩摘要全文："); print(quote(after.compactionSummary));
  note("刷新后的 frozenMemorySnapshot 全文："); print(quote(after.frozenMemorySnapshot));
  print("—— 七幕完 ——");
}

const cleanups: Array<() => Promise<unknown> | void> = [];
const temporary = output + "." + run;
const info = console.info, warn = console.warn, error = console.error;
const diagnostics = new Map<string, number>();
function diagnostic(message: unknown) {
  const key = typeof message === "string" && /^[a-z_]+$/.test(message) ? message : "服务诊断";
  diagnostics.set(key, 1 + (diagnostics.get(key) ?? 0));
  appendFileSync(logPath, "[诊断 " + new Date().toISOString() + "] " + key + "\n");
}
const started = performance.now();
const heartbeat = setInterval(() => {
  const progress = "📌 [运行进度] 当前「" + act + "」，累计 " + seconds(performance.now() - started) + "。\n";
  process.stdout.write(progress);
  appendFileSync(logPath, progress);
}, 15_000);
try {
  console.info = (name) => { if (name !== "worker_finished") diagnostic(name); };
  console.warn = console.error = diagnostic;
  try {
    await perform(cleanups);
  } finally {
    let failed = false;
    for (const close of cleanups.reverse()) {
      try { await close(); } catch { failed = true; }
    }
    if (failed) throw new Error("关闭服务连接时出错");
  }
  if (diagnostics.size) note("运行期间服务诊断计数：" + [...diagnostics].map(([name, n]) => name + " × " + n).join("，") + "。");
  await writeFile(temporary, pages.join("\n\n") + "\n\n", { mode: 0o600, flag: "wx" });
  await rename(temporary, output);
  const finished = "回放已保存至 " + output + "，运行日志为 " + logPath + "。\n";
  process.stdout.write(finished);
  appendFileSync(logPath, finished);
} catch (failure) {
  const message = "回放停在「" + act + "」：" + (failure instanceof Error ? failure.message.split("\n")[0].slice(0, 240) : "未知错误") + "\n";
  process.stderr.write(message);
  appendFileSync(logPath, message);
  process.exitCode = 1;
} finally {
  clearInterval(heartbeat);
  console.info = info; console.warn = warn; console.error = error;
  await rm(temporary, { force: true });
}
