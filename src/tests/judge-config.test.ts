import { expect, test } from "bun:test";
import { judgeConfig, judgeEnvironment } from "../../scripts/agent-eval/judge-config";

const env = {
  LLM_PRIMARY_MODEL: "openai:gpt-5.4-mini", LLM_FALLBACK_MODEL: "ark:backup",
  ARK_BASE_URL: "https://ark.invalid", ARK_API_KEY: "ark-key", OPENAI_API_KEY: "openai-key",
};

test("judge reports identify the provider and exclude both credentials", () => {
  expect(judgeConfig(env, "openai:gpt-5.4")).toEqual({ judge: "gpt-5.4", judgeProvider: "openai" });
  expect(judgeConfig(env, "ark:backup")).toEqual({ judge: "backup", judgeProvider: "ark" });
});

test("DeepEval gets only the selected provider credentials", () => {
  expect(judgeEnvironment(env, "openai:gpt-5.4")).toEqual({
    EVAL_JUDGE_PROVIDER: "openai", EVAL_JUDGE_MODEL: "gpt-5.4", OPENAI_API_KEY: "openai-key",
  });
  expect(judgeEnvironment(env, "ark:backup")).toEqual({
    EVAL_JUDGE_PROVIDER: "ark", EVAL_JUDGE_MODEL: "backup", ARK_API_KEY: "ark-key", ARK_BASE_URL: env.ARK_BASE_URL,
  });
});

test("invalid or non-independent judges fail before the evaluation starts", () => {
  for (const spec of ["", "openai:", "unsupported:model", "openai", "openai:gpt-5.4 mini"])
    expect(() => judgeConfig(env, spec)).toThrow("EVAL_JUDGE_MODEL");
  for (const spec of ["openai:gpt-5.4-mini", "openai:gpt-5.4-mini-2026-03-17"])
    expect(() => judgeConfig(env, spec)).toThrow("independent");
  expect(() => judgeConfig({ ...env, OPENAI_API_KEY: "" }, "openai:gpt-5.4")).toThrow("OPENAI_API_KEY");
  expect(() => judgeConfig({ ...env, ARK_API_KEY: "" }, "ark:backup")).toThrow("ARK_API_KEY");
});
