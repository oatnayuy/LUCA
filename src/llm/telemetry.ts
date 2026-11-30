import { LangfuseSpanProcessor } from "@langfuse/otel";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { CoreEnv } from "../config/env";

export function startTracing(env: CoreEnv) {
  if (!env.LANGFUSE_PUBLIC_KEY || !env.LANGFUSE_SECRET_KEY) return async () => {};
  const provider = new NodeTracerProvider({
    spanProcessors: [new LangfuseSpanProcessor({
      baseUrl: env.LANGFUSE_BASE_URL,
      publicKey: env.LANGFUSE_PUBLIC_KEY,
      secretKey: env.LANGFUSE_SECRET_KEY,
    })],
  });
  provider.register();
  return () => provider.shutdown();
}
