import { expect, test } from "bun:test";

type Stack = {
  services: { hindsight: { command: string[]; environment: Record<string, string>; volumes: string[] } };
  secrets: Record<string, { environment?: string; file?: string }>;
};
const load = async (path: string) => Bun.YAML.parse(await Bun.file(path).text()) as Stack;

test("the GPT stack keeps SiliconFlow vectors and legacy Doubao vectors in separate stores", async () => {
  const stack = await load("compose.hindsight.yml");
  const previous = await load("infra/compose.hindsight-ark.yml");
  const { environment, volumes } = stack.services.hindsight;
  expect(environment.HINDSIGHT_API_LLM_BASE_URL).toBe("https://api.openai.com/v1");
  expect(environment.HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL).toBe("https://api.siliconflow.cn/v1");
  expect(environment.HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL).toBe("Qwen/Qwen3-Embedding-0.6B");
  expect(environment.HINDSIGHT_API_EMBEDDINGS_OPENAI_DIMENSIONS).toBe("1024");
  expect(environment.HINDSIGHT_API_RERANKER_PROVIDER).toBe("siliconflow");
  const review = "./infra/luca_review.py:/app/api/luca_review.py:ro";
  for (const instance of [stack, previous]) {
    expect(instance.services.hindsight.environment.HINDSIGHT_API_HTTP_EXTENSION).toBe("luca_review:LucaReview");
    expect(instance.services.hindsight.environment.HINDSIGHT_API_LLM_TRACE_ENABLED).toBe("false");
  }
  expect(volumes).toEqual([review, "qwen3_06b_1024:/home/hindsight/.pg0"]);
  expect(previous.services.hindsight.volumes).toEqual([review, "data:/home/hindsight/.pg0"]);
  expect(stack.secrets.openai_key.environment).toBe("OPENAI_API_KEY");
  expect(stack.secrets.siliconflow_key.file).toContain("SILICONFLOW_API_KEY_FILE");
});

test("Hindsight refuses missing or mixed credentials before starting its clients", async () => {
  const { command } = (await load("compose.hindsight.yml")).services.hindsight;
  // Expand Compose's escaped dollars, substituting only secret files and the app launch.
  const script = command[2].replaceAll("$$", "$")
    .replace("cat /run/secrets/openai_key", 'printf %s "$LLM"')
    .replace("cat /run/secrets/siliconflow_key", 'printf %s "$SF"')
    .replace("exec /app/start-all.sh", [
      'test "$HINDSIGHT_API_LLM_API_KEY" = "$LLM"',
      'test "$HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY" = "$SF"',
      'test "$HINDSIGHT_API_RERANKER_SILICONFLOW_API_KEY" = "$SF"',
    ].join("\n"));
  expect(script).not.toContain("/app/");
  expect(script).not.toContain("/run/secrets/");
  const launch = (LLM: string, SF: string) => {
    const result = Bun.spawnSync([...command.slice(0, 2), script], { env: { LLM, SF } });
    expect(result.stderr.toString() + result.stdout.toString()).not.toContain("fixture-");
    return result.exitCode;
  };
  expect(launch("fixture-gpt", "fixture-sf")).toBe(0);
  expect(launch("fixture-gpt", "")).not.toBe(0);
  expect(launch("fixture-gpt", " ")).not.toBe(0);
  expect(launch("", "fixture-sf")).not.toBe(0);
  expect(launch("fixture-gpt", "fixture-gpt")).not.toBe(0);
});
