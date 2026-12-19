import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, wrapLanguageModel } from "ai";
import type { LanguageModel } from "ai";
import { startObservation } from "@langfuse/tracing";
import type { WorkerEnv } from "../config/env";
import { untilAborted } from "./abort";
import type { TraceParent } from "./telemetry";

export type ModelV4 = Extract<LanguageModel, { specificationVersion: "v4" }>;
type StreamPart = Awaited<ReturnType<ModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;
type TraceMetadata = Record<string, string>;

function compatibleBody(body: Record<string, any>) {
  const system = body.messages.filter((message: { role: string }) => message.role === "system");
  return {
    ...body,
    messages: [
      ...(system.length ? [{ role: "system", content: system.map((message: { content: string }) => message.content).join("\n\n") }] : []),
      ...body.messages.filter((message: { role: string }) => message.role !== "system"),
    ],
  };
}

export function createModels(env: WorkerEnv) {
  const select = (spec: string): ModelV4 => {
    const colon = spec.indexOf(":");
    const name = spec.slice(colon + 1);
    switch (spec.slice(0, colon)) {
      case "openai": {
        const client = createOpenAI({ apiKey: env.OPENAI_API_KEY });
        return name.startsWith("gpt-6") ? client.responses(name) : client.chat(name);
      }
      case "ark": return createOpenAICompatible({
        name: "ark", baseURL: env.ARK_BASE_URL, apiKey: env.ARK_API_KEY,
        includeUsage: true,
        supportsStructuredOutputs: true,
        transformRequestBody: (body) => ({ ...compatibleBody(body), thinking: { type: "disabled" } }),
      }).chatModel(name);
      case "anthropic": return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(name);
      default: return createOpenAICompatible({
        transformRequestBody: compatibleBody,
        name: "compatible", baseURL: env.OPENAI_COMPATIBLE_BASE_URL!, apiKey: env.OPENAI_COMPATIBLE_API_KEY,
        supportsStructuredOutputs: true,
      }).chatModel(name);
    }
  };
  return {
    discovery: select(env.LLM_DISCOVERY_MODEL ?? env.LLM_GATE_MODEL ?? env.LLM_PRIMARY_MODEL),
    gate: select(env.LLM_GATE_MODEL ?? env.LLM_PRIMARY_MODEL),
    primary: select(env.LLM_PRIMARY_MODEL),
    fallback: select(env.LLM_FALLBACK_MODEL),
    summary: select(env.LLM_SUMMARY_MODEL ?? env.LLM_FALLBACK_MODEL),
  };
}

export function measureGeneration(model: ModelV4, name: string, metadata: TraceMetadata, parentSpanContext?: TraceParent): ModelV4 {
  return wrapLanguageModel({
    model,
    middleware: {
      async wrapGenerate({ doGenerate }) {
        const span = startObservation(name, { model: model.modelId, metadata }, { asType: "generation", parentSpanContext });
        try {
          const result = await doGenerate();
          span.update({ usageDetails: usageDetails(result.usage) });
          return result;
        } catch (error) {
          span.update({ level: "ERROR", statusMessage: "Model call failed" });
          throw error;
        } finally {
          span.end();
        }
      },
    },
  });
}

function usageDetails(usage: Extract<StreamPart, { type: "finish" }>["usage"]) {
  const input = usage.inputTokens.total ?? 0;
  const output = usage.outputTokens.total ?? 0;
  const cacheRead = usage.inputTokens.cacheRead ?? 0;
  const cacheWrite = usage.inputTokens.cacheWrite ?? 0;
  return {
    input: Math.max(0, input - cacheRead - cacheWrite),
    output,
    total: input + output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
}

export function routeStream(
  primary: ModelV4,
  fallback: ModelV4,
  metadata: TraceMetadata,
  { firstTokenMs = 8000, parentSpanContext }: { firstTokenMs?: number; parentSpanContext?: TraceParent } = {},
): ModelV4 {
  let usingFallback = false;
  let step = 0;
  return wrapLanguageModel({
    model: primary,
    middleware: {
      async wrapStream({ params }) {
        const stepNumber = ++step;
        async function start(model: ModelV4) {
          const span = startObservation("llm.stream", {
            model: model.modelId,
            metadata: { ...metadata, step: stepNumber, fallback: usingFallback, provider: model.provider },
          }, { asType: "generation", parentSpanContext });
          const controller = new AbortController();
          const signal = AbortSignal.any([controller.signal, ...(params.abortSignal ? [params.abortSignal] : [])]);
          const timer = setTimeout(() => controller.abort(new DOMException("Model first token timed out", "TimeoutError")), firstTokenMs);
          let reader: ReadableStreamDefaultReader<StreamPart> | undefined;
          let ended = false;
          const end = (failed = false) => {
            if (ended) return;
            ended = true;
            if (failed) span.update({ level: "ERROR", statusMessage: "Model stream interrupted or failed" });
            span.end();
          };
          try {
            const providerOptions = { ...params.providerOptions };
            if (metadata.sessionId && model.provider.startsWith("openai.")) {
              providerOptions.openai = { ...providerOptions.openai, promptCacheKey: metadata.sessionId };
            } else if (metadata.sessionId && model.provider.startsWith("ark.")) {
              providerOptions.ark = { ...providerOptions.ark, prompt_cache_key: metadata.sessionId };
            }
            const attempt = model.doStream({ ...params, providerOptions, abortSignal: signal });
            const response = await untilAborted(attempt, signal);
            reader = response.stream.getReader();
            const source = reader;
            const buffered: StreamPart[] = [];
            for (;;) {
              const next = await untilAborted(source.read(), signal);
              if (next.done) throw new Error("Model ended before producing a response");
              const part = next.value;
              if (part.type === "error") throw part.error;
              if (part.type === "finish" && ["error", "interrupted"].includes(part.finishReason.unified)) {
                throw new Error("Model ended before producing a response");
              }
              if (part.type !== "raw" && part.type !== "ping") buffered.push(part);
              if (((part.type === "text-delta" || part.type === "reasoning-delta") && part.delta) || part.type === "tool-call" || part.type === "finish") break;
              if (buffered.length >= 4096) throw new Error("Model prelude exceeded the buffer limit");
            }
            clearTimeout(timer);

            // Once a tool call or text becomes visible, retrying this step could duplicate side effects or output.
            span.update({ completionStartTime: new Date() });
            signal.addEventListener("abort", () => end(true), { once: true });
            let index = 0;
            return {
              ...response,
              stream: new ReadableStream<StreamPart>({
                async pull(output) {
                  try {
                    const next = index < buffered.length
                      ? { done: false as const, value: buffered[index++] }
                      : await untilAborted(source.read(), signal);
                    if (next.done) {
                      end();
                      output.close();
                      return;
                    }
                    const part = next.value;
                    if (part.type === "finish") span.update({ usageDetails: usageDetails(part.usage) });
                    if (part.type === "error") end(true);
                    output.enqueue(part);
                  } catch (error) {
                    end(true);
                    output.error(error);
                    void source.cancel().catch(() => {});
                  }
                },
                cancel() {
                  controller.abort();
                  end(true);
                  void source.cancel().catch(() => {});
                },
              }),
            };
          } catch (error) {
            controller.abort();
            void reader?.cancel().catch(() => {});
            end(true);
            throw error;
          } finally {
            clearTimeout(timer);
          }
        }

        if (usingFallback) return start(fallback);
        try {
          return await start(primary);
        } catch (error) {
          if (params.abortSignal?.aborted) throw error;
          usingFallback = true;
          console.info("llm_fallback", { ...metadata, step: stepNumber,
            status: APICallError.isInstance(error) ? error.statusCode : undefined });
          return start(fallback);
        }
      },
    },
  });
}
