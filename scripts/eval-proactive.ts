import { wrapLanguageModel } from "ai";
import { eq } from "drizzle-orm";
import { discoveryTurns, messages, followUps, sessions } from "../src/db/schema";
import { createMemoryService } from "../src/memory/service";
import { runDiscovery } from "../src/proactive/discoveryWorker";
import { readWorkerEnv } from "../src/config/env";
import { createModels } from "../src/llm/provider";
import { parseProactiveConfig } from "../src/proactive/config";
import { runFollowUp } from "../src/proactive/run";
import { scheduleInspection } from "../src/proactive/schedule";
import { gatewayFixture } from "../src/tests/gatewayFixture";
import { budget, confusion, distribution, pricesSchema } from "./agent-eval/metrics";
import { usage } from "./agent-eval/runtime";
import type { Usage } from "./agent-eval/runtime";

import { notifications as cases } from "./agent-eval/notifications";
const models = createModels(readWorkerEnv());
const model = models.gate;
const prices = pricesSchema.parse(JSON.parse(process.env.EVAL_PRICES_JSON ?? process.env.EVAL_PRICES ?? "{}"));
const clock = new Date("2026-12-13T18:30:00Z");

async function trial([id, expected, detail]: typeof cases[number], review: boolean) {
  const f = await gatewayFixture(model);
  const calls: (Usage & { stage: string })[] = [];
  const start = performance.now();
  let actual: boolean | undefined;
  let result = "error";
  try {
    const runtime = {
      db: f.db, redis: f.redis, prefix: f.env.REDIS_PREFIX, dispatch: f.tasks.dispatch, now: () => clock,
      config: parseProactiveConfig(JSON.stringify({ timeZone: "Asia/Shanghai", app: { review }, skills: [], workers: [] })),
      memory: { async getSnapshot() { return ""; }, async recall() { return ""; } },
      model: wrapLanguageModel({ model, middleware: {
        async wrapStream({ doStream }) {
          const record = { stage: "decide" };
          calls.push(record);
          const stream = await doStream();
          return { ...stream, stream: stream.stream.pipeThrough(new TransformStream({
            transform(part, controller) {
              if (part.type === "finish") Object.assign(record, usage(part.usage));
              controller.enqueue(part);
            },
          })) };
        },
        async wrapGenerate({ doGenerate }) {
          const record = { stage: "review" };
          calls.push(record);
          const response = await doGenerate();
          Object.assign(record, usage(response.usage));
          return response;
        },
      } }),
    };
    const item = await scheduleInspection(f.db, runtime.prefix, runtime.config, {
      userId: f.userId, triggerType: "检查这条更新是否值得现在通知用户", eventKey: id, payload: { detail },
      quietHours: id === "quiet" ? { start: "23:00", end: "08:00", timeZone: "Asia/Shanghai" } : undefined,
    }, clock);
    if (!item) throw new Error("Missing inspection");
    result = await runFollowUp(runtime, item.id, item.revision);
    const rows = await f.rows(item.sessionId);
    if (rows.length > 1 || (result === "notify") !== (rows.length === 1)) throw new Error("Delivery mismatch");
    actual = rows.length === 1;
  } catch (error) {
    console.warn("trial_failed", id, error instanceof Error ? error.name : "unknown");
    process.exitCode = 1;
  } finally {
    const ms = Math.round(performance.now() - start);
    await f.close();
    console.info(review ? "review" : "standard", id, result, ms + "ms");
    results.push({ id, review, expected, actual, result, calls, ms });
  }
}
type Row = { id: string; review: boolean; expected: boolean; actual?: boolean; result: string; calls: (Usage & {stage: string})[]; ms: number };
async function measureDiscovery(enabled: boolean) {
  const f = await gatewayFixture(model);
  const calls: Usage[] = [];
  const config = parseProactiveConfig(enabled ? JSON.stringify({
    discovery: { batchSize: 2, tools: [], policy: "Consider upcoming commitments with explicit dates. Schedule a useful check before the deadline. Ignore casual remarks." },
  }) : undefined);
  const { db, userId, redis, env: { REDIS_PREFIX: prefix } } = f;
  let facts = 0;
  const track = (model: typeof models.gate) => wrapLanguageModel({ model, middleware: { async wrapGenerate({ doGenerate }) {
      const response = await doGenerate();
      calls.push(usage(response.usage));
      return response;
    } } });
  const memory = createMemoryService({redis, prefix, model:track(model),
    adapter: () => ({
      async catalog() { return { topics: [], search: async () => [] }; },
      async lookup() { return []; }, async searchNotes() { return []; },
      async saveFacts(rows) { facts += rows.length; },
      async save(groups) { facts += groups.reduce((total, group) => total + group.facts.length, 0); },
    }),
  });
  try {
    const [session] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
    for (const text of ["后天上午十点我要提交毕业设计，最后的演示还没准备好。","今天的晚霞好漂亮。"]) {
      const [user] = await db.insert(messages).values({sessionId:session.id, role:"user", status:"done", content:text}).returning();
      if(enabled) await db.insert(discoveryTurns).values({namespace:prefix,sessionId:session.id,messageId:user.id});
      memory.ingestTurnAsync(session, text, "好的。", {messageId: user.id, explicit: false});
    }
    await runDiscovery({db,prefix,config,model:track(models.discovery),memory}, session.id);
    await memory.flush(session);
    const rows = await db.select().from(followUps).where(eq(followUps.sessionId, session.id));
    const { input, output, cached, tokens, count } = budget(calls, model.modelId, {});
    return { enabled, count, input, output, cached, tokens, facts, followUps: rows.length,
      valid: count === (enabled ? 2 : 1) && facts > 0 && (enabled
        ? rows.length === 1 && rows[0].source === "discovered" && !rows[0].skill && rows[0].dueAt > new Date()
        : !rows.length) };
  } finally { await memory.drain(); await f.close(); }
}

if (Bun.argv.includes("--discovery")) {
  const rows = [await measureDiscovery(false), await measureDiscovery(true)];
  const file = "reports/discovery-" + Date.now() + ".json";
  await Bun.write(file, JSON.stringify(rows, null, 2));
  console.info(file, rows);
  process.exit(rows.every(r => r.valid) ? 0 : 1);
}

const results: Row[] = [];
for (const [i, sample] of cases.entries()) {
  await trial(sample, i % 2 === 0);
  await trial(sample, i % 2 !== 0);
}
const report = [false, true].map(review => {
  const rows = results.filter(r => r.review === review);
  const calls = rows.flatMap(r => r.calls);
  const { example, cost, ...tokens } = budget(calls, model.modelId, prices);
  return { review, ...tokens, costRmb: example ? null : cost, reviewCalls: calls.filter(c => c.stage === "review").length,
    latencyMs: distribution(rows.map(r => r.ms)), matrix: confusion(rows.filter(r => r.id !== "quiet")),
    quietPassed: rows.some(r => r.id === "quiet" && r.result === "deferred" && !r.calls.length) };
});
const path = "reports/proactive-" + Date.now() + ".json";
await Bun.write(path, JSON.stringify({ report, results }, null, 2));
console.info(path, JSON.stringify(report));
