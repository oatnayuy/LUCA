import type { WorkerEnv } from "../../src/config/env";

type JudgeEnv = Pick<WorkerEnv, "LLM_PRIMARY_MODEL" | "LLM_FALLBACK_MODEL" | "OPENAI_API_KEY" | "ARK_API_KEY" | "ARK_BASE_URL">;

// Only public model identifiers belong in config.json and in the resume check.
export function judgeConfig(env: JudgeEnv, spec = process.env.EVAL_JUDGE_MODEL ?? env.LLM_FALLBACK_MODEL) {
  const colon = spec.indexOf(":");
  const provider = spec.slice(0, colon), model = spec.slice(colon + 1);
  if (colon < 0 || (provider !== "openai" && provider !== "ark") || !model || /\s/.test(model))
    throw new Error("EVAL_JUDGE_MODEL must be openai:<model> or ark:<model>");
  const key = provider === "openai" ? "OPENAI_API_KEY" : "ARK_API_KEY";
  if (!env[key]?.trim()) throw new Error("Judge requires " + key);
  const primary = env.LLM_PRIMARY_MODEL.slice(env.LLM_PRIMARY_MODEL.indexOf(":") + 1);
  const family = (id: string) => id.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  if (model === primary || (provider === "openai" && family(model) === family(primary)))
    throw new Error("Choose a judge independent of the primary model");
  return { judgeProvider: provider, judge: model } as const;
}

export function judgeEnvironment(env: JudgeEnv, spec?: string) {
  const { judgeProvider, judge } = judgeConfig(env, spec);
  return {
    EVAL_JUDGE_PROVIDER: judgeProvider, EVAL_JUDGE_MODEL: judge,
    ...(judgeProvider === "openai" ? { OPENAI_API_KEY: env.OPENAI_API_KEY } :
      { ARK_BASE_URL: env.ARK_BASE_URL, ARK_API_KEY: env.ARK_API_KEY }),
  };
}
