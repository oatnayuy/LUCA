import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { readGatewayEnv, readWorkerEnv } from "../src/config/env";
import { createModels } from "../src/llm/provider";
import { prepare } from "./conversation-eval/run";
import type { RecordRow } from "./conversation-eval/evaluate";
import { assess } from "./agent-eval/assess";
import { conversations, jsonLines, parseEdition, suiteFor, validateRows } from "./agent-eval/chat";
import { events, gates } from "./agent-eval/gates";
import { allCards, judge } from "./agent-eval/judge";
import { proactive, proactiveCards, discoveryCases, opportunities } from "./agent-eval/proactive";
import { followups } from "./agent-eval/journey";
import { forLiveRecall, isReplayGap } from "./agent-eval/replay";
import { probes } from "./memory-eval/probes";
import { questions } from "./memory-eval/holdout";
import { notifications } from "./agent-eval/notifications";
import { profileRace } from "./agent-eval/profileRace";
import { config, regression, version } from "./agent-eval/regression";
import { publish } from "./agent-eval/report";
import { runtime } from "./agent-eval/runtime";
import { inventory, recallPolicy, category } from "./agent-eval/scenarios";
import { observeUsage } from "./agent-eval/model-usage";

const { values } = parseArgs({ options: {
  live: { type: "boolean" }, report: { type: "string" }, resume: { type: "string" },
  extended: { type: "boolean" }, strict: { type: "boolean" },
  plan: { type: "boolean" }, edition: { type: "string" },
} });
type Suite = ReturnType<typeof suiteFor>;
async function preflight({ edition, cases, trials, replays, probes: performance }: Suite) {
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  assert.equal(new Set(trials.map(t => t.s.id + "/" + t.round)).size, trials.length);
  const manifest = [];
  for (const s of [...cases, ...performance.map(t => t.s)]) {
    const { prompt, context } = await prepare(s);
    assert(!prompt.includes(s.goal) && context.messages.at(-1)?.role === "user", "Invalid fixture " + s.id);
    for (const path of s.paths ?? []) for (const name of path) {
      assert(name in context.tools || (context.skills && name in context.skills.bound), "Unknown tool in " + s.id);
    }
    manifest.push({ category: category(s), group: s.group, id: s.id, input: s.input, goal: s.goal,
      scope: s.side ? "side" : "main", attempts: trials.filter(t => t.s === s).length || 1, recall: recallPolicy(s),
      ...(s.recorded && { expectUnknown: !!s.expectUnknown, fixedGap: !s.legacy && isReplayGap(s),
        historyGoal: s.legacy ? s.goal : forLiveRecall(s).goal }),
      paths: s.paths ?? [[]], estimatedFirstInput: context.estimatedTokens });
  }
  const coverage = inventory(trials);
  if (values.plan) {
    const suites = {
      gateway: { continuousChecks: followups.length, metrics: ["HTTP 首字", "整轮耗时", "压缩", "缓存", "切备", "断线重放"] },
      proactive: { dispatchEvents: events.length, notifications: notifications.length * 2,
        discovery: discoveryCases.length, autonomous: opportunities.length },
      memory: ["主题写入", "闭卷与记忆对照", "跨用户与房间隔离"],
      extended: {
        recall: { arms: ["固定材料", "真实检索"], perArm: replays.length,
          fixedAnswerable: replays.filter(s => !s.expectUnknown).length,
          answerable: replays.filter(s => !(s.legacy ? s : forLiveRecall(s)).expectUnknown).length },
        memory: { questions: probes.length, variants: 6 }, holdout: { questions: questions.length, stages: 2, variants: 3 },
        retention: "在线提取与补漏", dreaming: ["原始", "日常", "深度"], smoke: "真实服务与 Langfuse 链路",
      },
    };
    console.log(JSON.stringify({ edition, coverage, suites, cases: manifest.slice(0, cases.length), performanceProbes: manifest.slice(cases.length) }, null, 2));
    return;
  }
  for (const c of coverage) console.info(c.name, c.cases, "题 /", c.attempts, "次 · 首轮应查、免查、可选", c.required, c.forbidden, c.optional);
  console.info(edition, "预检通过", cases.length, "道题，", trials.length, "次独立作答，另有", performance.length, "道性能对照，", events.length, "个历史派单事件，",notifications.length * 2,"次应用通知检查，",discoveryCases.length,"个发现样本。");
}

async function collect(dir: string, suite: Suite) {
  const env = readWorkerEnv();
  const current = config(!!values.extended, suite.edition);
  assert(await Bun.file(".venv-eval/bin/python").exists(), "Install scripts/agent-eval/requirements.txt first");
  if (current.extended) {
    const gateway = readGatewayEnv();
    assert.notEqual(env.LLM_PRIMARY_MODEL, env.LLM_FALLBACK_MODEL, "Smoke tests require distinct primary and fallback models");
    assert(gateway.LANGFUSE_PUBLIC_KEY && gateway.LANGFUSE_SECRET_KEY &&
      ["localhost", "127.0.0.1", "[::1]"].includes(new URL(gateway.LANGFUSE_BASE_URL).hostname),
      "Configure local Langfuse before running the extended evaluation");
  }
  const path = (name: string) => dir + "/" + name + ".json";
  const exists = (name: string) => Bun.file(path(name)).exists();
  const get = (name: string) => Bun.file(path(name)).json();
  const save = (name: string, result: unknown) => Bun.write(path(name), JSON.stringify(result, null, 2));
  if (values.resume) {
    const previous = await get("config");
    assert.deepEqual({ ...previous, date: current.date }, current, "Models, prices or evaluation mode changed");
  } else {
    await mkdir("reports", { recursive: true });
    await mkdir(dir);
    await save("config", current);
  }
  console.info("本次记录", dir);
  const chat = dir + "/chat.jsonl";
  const perf = dir + "/performance.jsonl";
  const rows = () => jsonLines<RecordRow>(chat);
  const prior = await rows();
  const priorProbes = await jsonLines<RecordRow>(perf);
  validateRows(prior, suite.trials);
  validateRows(priorProbes, suite.probes);
  const tests = await regression(dir);
  if (!tests.ok || !tests.check) console.warn("回归未通过，报告将标记失败。");
  process.env.AGENT_EVAL_OUTPUT = dir;
  observeUsage(dir, "主评估");
  // Exercise the real gateway first, before spending the larger dialogue and judge budgets.
  if (!await exists("runtime")) await save("runtime", await runtime(env));
  async function run(script: string, ...args:string[]) {
    const child = Bun.spawn([process.execPath, "--preload", "./scripts/agent-eval/preload.ts", "scripts/" + script + ".ts", ...args], {
      stdout: "inherit", stderr: "inherit", env: { ...process.env, AGENT_EVAL_SUITE: script },
    });
    return await child.exited === 0;
  }
  const outcome: Record<string, boolean> = await exists("extended") ? await get("extended") : {};
  let saved = Promise.resolve();
  async function extended(name:string, script:string, ...args:string[]) {
    if (!current.extended || name in outcome) return;
    console.info("开始专项",name);
    outcome[name] = await run(script,...args);
    saved = saved.then(async()=>{ await save("extended",outcome); });
    await saved;
    console.info("专项结束",name,outcome[name]);
  }
  async function primary() {
    for (const name of ["topics", "hindsight"]) {
      if (!await exists(name)) {
        const ok = await run("eval-" + name);
        assert(await exists(name), "Incomplete memory evaluation " + name);
        if (!ok) process.exitCode = 1;
      }
    }
    if (!await exists("gates")) await save("gates", await gates(env));
    if (!await exists("profileRace")) await save("profileRace", await profileRace());
    if (!await exists("proactive")) await save("proactive", await proactive(env));
    await judge(dir, env, allCards(await rows(), await get("topics"), await get("runtime"), proactiveCards(await get("proactive"))));
    await extended("smoke","smoke-real");
  }
  // Keep TTFT cohorts away from concurrent bulk ingestion and judge traffic.
  const model = createModels(env).primary;
  await conversations(chat, model, prior, suite.trials);
  await conversations(perf, model, priorProbes, suite.probes);
  await extended("recall", "eval-recall", "--live", "--edition", suite.edition);
  // Remaining suites have separate users, banks and queues. Let siblings finish cleanup on failure.
  const work = await Promise.allSettled([
    primary(),
    extended("memory","eval-memory").then(()=>extended("retention","eval-retention","--live")),
    extended("holdout","eval-holdout").then(()=>extended("dreaming","eval-dreaming","--live")),
  ]);
  for (const result of work) if (result.status==="rejected") throw result.reason;
}

async function main() {
  if (values.plan) {
    assert(!values.live && !values.resume && !values.report && !values.strict && !values.extended, "Use --plan alone");
    return preflight(suiteFor(parseEdition(values.edition ?? "v2")));
  }
  assert([values.live, values.resume, values.report].filter(Boolean).length <= 1, "Pick live, resume or report");
  assert(!values.extended || values.live || values.resume, "Extended requires live or resume");
  const previous = values.resume || values.report;
  if (!previous && !values.live) {
    assert(!values.strict, "Strict requires a recorded or live run");
    await preflight(suiteFor(parseEdition(values.edition ?? "v2")));
    console.info("仅检查题库。加 --live 将调用真实模型和本地服务。");
    return;
  }
  const dir = (previous ?? "reports/agent-" + crypto.randomUUID()).replace(/\/$/, "");
  assert(/^agent-[a-f0-9-]{36}$/.test(dir.split("/").at(-1)!) &&
    resolve(dir, "..") === resolve("reports"), "Use a run directory inside reports/");
  const previousConfig = previous && await Bun.file(dir + "/config.json").json();
  const suite = suiteFor(parseEdition(values.edition ?? (previous ? previousConfig.edition : "v2")));
  if (previous) assert.equal(previousConfig.edition, suite.edition, "Cannot mix evaluation editions");
  if (!values.report) {
    await preflight(suite);
    await collect(dir, suite);
  }
  assert.equal((await Bun.file(dir + "/config.json").json()).version, version(), "Source changed, use the original revision or start a new run");
  const assessment = await assess(dir);
  await publish(dir, assessment);
  if (values.strict && assessment.blockers.length) process.exitCode = 1;
  if (assessment.sum.unscored || assessment.sum.missingScores || !assessment.sum.regression.ok ||
      !assessment.sum.regression.check || !assessment.topics.ok || !assessment.history.ok ||
      (assessment.sum.extended && !Object.values(assessment.sum.extended).every(Boolean))) process.exitCode = 1;
}
await main();
