import { parseArgs } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { strict as assert } from "node:assert";
import { createModels } from "../src/llm/provider";
import { readWorkerEnv } from "../src/config/env";
import { chatLimits } from "../src/skills/budget";
import { scenarios } from "./conversation-eval/cases";
import { prepare } from "./conversation-eval/run";
import { evaluate, outcome, report } from "./conversation-eval/evaluate";
import type { RecordRow } from "./conversation-eval/evaluate";

async function main() {
  const { values } = parseArgs({ options: {
    live: { type: "boolean" }, judge: { type: "boolean" }, workers: { type: "boolean" }, candidate: { type: "string" },
    case: { type: "string", multiple: true }, repeat: { type: "string", default: "1" },
  } });
  const repeat = Number(values.repeat);
  assert(Number.isInteger(repeat) && repeat > 0 && repeat <= 20, "--repeat 需要 1 到 20 的整数");
  const selected = scenarios.filter(s => !values.case || values.case.includes(s.id));
  if (values.case) assert.equal(selected.length, new Set(values.case).size, "--case 包含未知编号");
  assert(new Set(scenarios.map(s => s.id)).size === scenarios.length, "存在重复的用例编号");
  const arms = [{ name: "当前", prompt: undefined as string | undefined }];
  if (values.candidate !== undefined) {
    const prompt = (await Bun.file(values.candidate).text()).trim();
    assert(prompt, "候选提示词文件为空");
    arms.push({ name: "候选", prompt });
  }
  for (const s of selected) {
    for (const arm of arms) {
      const { context } = await prepare(s, arm.prompt);
      assert.equal(context.messages.at(-1)?.role, "user");
      for (const path of s.paths ?? []) {
        assert(path.length <= chatLimits.calls && path.every((k, i) => k in context.tools ||
          (context.skills && k in context.skills.bound && path.slice(0, i).includes("load_skill"))), "不支持的工具路径 " + s.id);
      }
    }
  }
  if (!values.live) {
    console.log("离线预检通过，共 " + selected.length + " 条，" + arms.length + " 个版本。未调用模型，不计行为得分。");
    console.log("真实评估请加 --live，可用 --case memory-3 单独运行。");
    return;
  }

  const env = readWorkerEnv(), models = createModels(env);
  const judge = values.judge ? models.gate : undefined;
  const base = "reports/conversation-" + crypto.randomUUID();
  await mkdir("reports", { recursive: true });
  const rows: RecordRow[] = [];
  const total = selected.length * arms.length * repeat;
  console.log("开始多轮对话评估，共 " + total + " 次，报告 " + base + ".md");
  const prompts = Object.fromEntries(await Promise.all(arms.map(async a =>
    [a.name, (await prepare(selected[0], a.prompt)).context.instructions[0].content])));
  const meta = { primary: env.LLM_PRIMARY_MODEL, judge: judge && (env.LLM_GATE_MODEL ?? env.LLM_PRIMARY_MODEL),
    workers: !!values.workers, prompts };
  for (let round = 1; round <= repeat; round++) {
    for (const [i, s] of selected.entries()) {
      // Alternate which prompt goes first to distribute warm-cache effects.
      for (const arm of (i + round) % 2 ? arms : arms.toReversed()) {
        const row = await evaluate(s, models.primary, arm.name, round, arm.prompt, judge, values.workers ? models.primary : undefined);
        rows.push(row);
        console.log(rows.length + "/" + total, s.id, arm.name, outcome(row), row.error ?? "");
        await writeFile(base + ".json", JSON.stringify({ ...meta, total, rows }, null, 2));
        await writeFile(base + ".md", report(rows, meta.primary, meta.judge));
      }
    }
  }
  if (rows.some(r => outcome(r) !== "通过")) process.exitCode = 1;
}

if (import.meta.main) await main();
