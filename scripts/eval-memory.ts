import { cleanTopicQueue } from "./memory-eval/cleanup";
import { strict as assert } from "node:assert";
import Redis from "ioredis";
import { inferenceServices } from "../src/gateway/runtime";
import { evaluateAnswers } from "./memory-eval/answer";
import { compare, replayPreferred } from "./memory-eval/compare";
import { evaluateLayers } from "./memory-eval/layers";
import { save } from "./memory-eval/report";
import { classify } from "./memory-eval/score";
import { trial } from "./memory-eval/service";
import type { Trial } from "./memory-eval/service";

export async function evaluate(run: Trial, loadMs: number) {
  const settled = await run.settled();
  const [units, tree] = await Promise.all([run.units(), run.tree()]);
  assert.equal(settled.state.total_documents, run.turns.length);
  assert.equal(new Set(units.map(u => u.id)).size, units.length, "Memory listing changed during pagination");
  const groups = classify(tree, units);
  console.log("后台整理", settled.stable ? "完成" : "未完成", tree.observation_count, "条结论", groups.files.length, "个主题");
  const redis = new Redis(run.env.REDIS_URL, { maxRetriesPerRequest: 1, commandTimeout: 2000 });
  const services = inferenceServices(run.env, redis);
  try {
    await redis.ping();
    const answers = await evaluateAnswers(run, services, units);
    console.log("开始独立会话的快照、隔离和夜间整理检查");
    const layers = await evaluateLayers(run, services, redis);
    const comparison = await compare(run);
    const preferred = await replayPreferred(run, services.models.primary);
    const rawCount = units.filter(row => row.fact_type !== "observation").length;
    const names = units.filter(row => row.fact_type === "observation" && /室友|陈晨|小橘|小鹿/.test(row.text)).map(row => row.text);
    await save({ names, runId: run.id, model: run.env.LLM_PRIMARY_MODEL, time: new Date().toISOString(),
      loadMs, settled, rawCount, answers, groups, layers, comparison, preferred });
    const failed = layers.probes.filter(p => !p.pass);
    if (!settled.stable || settled.state.failed_consolidation || settled.state.failed_operations || failed.length) {
      console.error("请检查后台整理或以下未通过项", failed.map(p => p.name));
      process.exitCode = 1;
    }
  } finally {
    await services.memory.drain();
    await cleanTopicQueue(redis, run.id);
    redis.disconnect();
  }
}

if (import.meta.main) {
  const run = trial("history-" + crypto.randomUUID());
  console.log("开始 Hindsight 长期记忆评测", run.id);
  try {
    await evaluate(run, await run.load());
  } finally {
    await run.remove(run.main);
  }
}
