import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { readWorkerEnv } from "../src/config/env";
import { createModels } from "../src/llm/provider";
import { prepare } from "./conversation-eval/run";
import type { RecordRow } from "./conversation-eval/evaluate";
import { assess } from "./agent-eval/assess";
import { cases, conversations, jsonLines, trials } from "./agent-eval/chat";
import { events, gates } from "./agent-eval/gates";
import { allCards, judge } from "./agent-eval/judge";
import { proactive, proactiveCards, discoveryCases } from "./agent-eval/proactive";
import { notifications } from "./agent-eval/notifications";
import { profileRace } from "./agent-eval/profileRace";
import { config, regression, version } from "./agent-eval/regression";
import { publish } from "./agent-eval/report";
import { runtime } from "./agent-eval/runtime";

const { values } = parseArgs({ options: {
  live: { type: "boolean" }, report: { type: "string" }, resume: { type: "string" },
  extended: { type: "boolean" }, strict: { type: "boolean" },
} });
async function preflight() {
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  assert.equal(new Set(trials.map(t => t.s.id + "/" + t.round)).size, trials.length);
  for (const s of cases) {
    const { prompt, context } = await prepare(s);
    assert(!prompt.includes(s.goal) && context.messages.at(-1)?.role === "user", "Invalid fixture " + s.id);
    for (const path of s.paths ?? []) for (const name of path) {
      assert(name in context.tools || (context.skills && name in context.skills.bound), "Unknown tool in " + s.id);
    }
  }
  console.info("预检通过", cases.length, "道题，", trials.length, "次独立作答，", events.length, "个历史派单事件，",notifications.length * 2,"次应用通知检查，",discoveryCases.length,"个发现样本。");
}

async function collect(dir: string) {
  const env = readWorkerEnv();
  const current = config(!!values.extended);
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
  assert(await Bun.file(".venv-eval/bin/python").exists(), "Install scripts/agent-eval/requirements.txt first");
  assert(env.ARK_API_KEY && (process.env.EVAL_JUDGE_MODEL ?? env.LLM_FALLBACK_MODEL).startsWith("ark:"), "Use an Ark judge");
  assert.notEqual(current.primary, current.judge, "Choose a judge independent of the primary model");
  console.info("本次记录", dir);
  const tests = await regression(dir);
  if (!tests.ok || !tests.check) console.warn("回归未通过，报告将标记失败。");
  // Exercise the real gateway first, before spending the larger dialogue and judge budgets.
  if (!await exists("runtime")) await save("runtime", await runtime(env));
  const chat = dir + "/chat.jsonl";
  const rows = () => jsonLines<RecordRow>(chat);
  async function run(script: string, ...args:string[]) {
    const child = Bun.spawn(["bun", "run", script,...args], {
      stdout: "inherit", stderr: "inherit", env: { ...process.env, AGENT_EVAL_OUTPUT: dir },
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
    await conversations(chat, createModels(env).primary, await rows());
    for (const name of ["topics", "hindsight"]) {
      if (!await exists(name)) {
        const ok = await run("eval:" + name);
        assert(await exists(name), "Incomplete memory evaluation " + name);
        if (!ok) process.exitCode = 1;
      }
    }
    if (!await exists("gates")) await save("gates", await gates(env));
    if (!await exists("profileRace")) await save("profileRace", await profileRace());
    if (!await exists("proactive")) await save("proactive", await proactive(env));
    await judge(dir, env, allCards(await rows(), await get("topics"), await get("runtime"), proactiveCards(await get("proactive"))));
    await extended("smoke","smoke:real");
  }
  // Measure gateway latency before background workloads. All other suites have
  // separate users, banks and queues. Let siblings finish cleanup on failure.
  const work = await Promise.allSettled([
    primary(),
    extended("recall","eval:recall","--live"),
    extended("memory","eval:memory").then(()=>extended("retention","eval:retention","--live")),
    extended("holdout","eval:holdout").then(()=>extended("dreaming","eval:dreaming","--live")),
  ]);
  for (const result of work) if (result.status==="rejected") throw result.reason;
}

async function main() {
  assert([values.live, values.resume, values.report].filter(Boolean).length <= 1, "Pick live, resume or report");
  assert(!values.extended || values.live || values.resume, "Extended requires live or resume");
  if (!values.report) await preflight();
  const previous = values.resume || values.report;
  if (!previous && !values.live) {
    assert(!values.strict, "Strict requires a recorded or live run");
    console.info("仅检查题库。加 --live 将调用真实模型和本地服务。");
    return;
  }
  const dir = (previous ?? "reports/agent-" + crypto.randomUUID()).replace(/\/$/, "");
  assert(/^agent-[a-f0-9-]{36}$/.test(dir.split("/").at(-1)!) &&
    resolve(dir, "..") === resolve("reports"), "Use a run directory inside reports/");
  if (!values.report) await collect(dir);
  assert.equal((await Bun.file(dir + "/config.json").json()).version, version(), "Source changed, use the original revision or start a new run");
  const assessment = await assess(dir);
  await publish(dir, assessment);
  if (values.strict && assessment.blockers.length) process.exitCode = 1;
  if (assessment.sum.unscored || assessment.sum.missingScores || !assessment.sum.regression.ok ||
      !assessment.sum.regression.check || !assessment.topics.ok || !assessment.history.ok ||
      (assessment.sum.extended && !Object.values(assessment.sum.extended).every(Boolean))) process.exitCode = 1;
}
await main();
