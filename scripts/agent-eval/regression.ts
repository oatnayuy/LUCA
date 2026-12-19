import { readFileSync } from "node:fs";
import { readWorkerEnv } from "../../src/config/env";
import type { Edition } from "./chat";
import type { Config, Regression } from "./assess";
import { judgeConfig } from "./judge-config";
import { pricesSchema } from "./metrics";

// Include untracked application and evaluation sources. Never read .env or reports here.
export function version() {
  const files = [...new Bun.Glob("{src,scripts}/**/*.{ts,py,json}").scanSync({ onlyFiles: true })];
  const digest = new Bun.CryptoHasher("sha256");
  for (const path of [...files, "bun.lock", "scripts/agent-eval/requirements.txt"].sort()) {
    digest.update(path + "\0").update(readFileSync(path)).update("\0");
  }
  return "4.0/" + digest.digest("hex");
}

export function evaluationCurrency(primary = process.env.LLM_PRIMARY_MODEL) {
  const currency = process.env.EVAL_CURRENCY ?? (primary?.startsWith("openai:") ? "USD" : "CNY");
  if (currency !== "USD" && currency !== "CNY") throw new Error("EVAL_CURRENCY must be USD or CNY");
  return currency;
}

export function config(extended: boolean, edition: Edition = "v2"): Config {
  const env = readWorkerEnv();
  const name = (spec: string) => spec.slice(spec.indexOf(":") + 1);
  for (const address of [env.DATABASE_URL, env.REDIS_URL, env.HINDSIGHT_BASE_URL,
    process.env.TEST_DATABASE_URL, process.env.TEST_REDIS_URL]) {
    if (address && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(address).hostname))
      throw new Error("Use only local test services");
  }
  return { primary: name(env.LLM_PRIMARY_MODEL), fallback: name(env.LLM_FALLBACK_MODEL),
    discovery: name(env.LLM_DISCOVERY_MODEL ?? env.LLM_GATE_MODEL ?? env.LLM_PRIMARY_MODEL),
    gate: name(env.LLM_GATE_MODEL ?? env.LLM_PRIMARY_MODEL), summary: name(env.LLM_SUMMARY_MODEL ?? env.LLM_FALLBACK_MODEL),
    ...judgeConfig(env), currency: evaluationCurrency(env.LLM_PRIMARY_MODEL),
    prices: pricesSchema.parse(JSON.parse(process.env.EVAL_PRICES_JSON || "{}")),
    edition, extended, version: version(), date: new Date().toISOString() };
}

export async function regression(dir: string) {
  const typeCheck = Bun.spawn(["bun", "run", "check"], { stdout: "inherit", stderr: "inherit" });
  const check = await typeCheck.exited === 0;
  const test = Bun.spawn(["bun", "test"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
  const [stdout, stderr, code] = await Promise.all([new Response(test.stdout).text(), new Response(test.stderr).text(), test.exited]);
  const log = stdout + "\n" + stderr;
  const pass = Number(log.match(/(\d+) pass\b/)?.[1] ?? 0);
  const fail = Number(log.match(/(\d+) fail\b/)?.[1] ?? -1);
  const names = Array.from(log.matchAll(/^\((?:pass|fail)\) (.+)$/gm), m => m[0].replace(/ \[[\d.]+(?:ms|s)\]$/, ""));
  const result: Regression = { check, pass, fail, names, ok: code === 0 && fail === 0 && pass > 0 && names.length === pass };
  console.log("类型检查", check, "回归通过", pass, "失败", fail, "明细", names.length);
  if (!result.ok) console.error(names.filter(name => name.startsWith("(fail)")));
  await Bun.write(dir + "/regression.json", JSON.stringify(result, null, 2));
  return result;
}
