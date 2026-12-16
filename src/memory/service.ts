import type { LanguageModel } from "ai";
import type Redis from "ioredis";
import { untilAborted } from "../llm/abort";
import type { MemoryProvider, MemorySession } from "./interface";
import { readReplyStyle } from "./replyStyle";
import { memoryKey, replyStyleKey } from "./scope";
import { recallContext, snapshot } from "./recall";
import { publicMemory } from "./evidence";
import { decideTopics, shortlist } from "./topics";
import type { MemoryAdapter } from "./store";
import { topicQueue } from "./topicQueue";
import type { QueueOptions } from "./topicQueue";

export type MemoryOptions = {
  adapter: MemoryAdapter;
  prefix: string;
  redis: Pick<Redis, "get" | "eval">;
  topics?: QueueOptions;
  model: LanguageModel;
};

export function createMemoryService({ adapter, prefix, redis, model, topics }: MemoryOptions) {
  const store = (scope: MemorySession) => adapter(memoryKey(prefix, scope));
  const queue = topicQueue(redis, prefix, partition => {
    const storage = adapter(partition);
    return {
      reconcile: storage.reconcile,
      async plan(turns, history) {
        const catalog = await storage.catalog();
        const candidates = await shortlist(catalog.topics, history.recent, turns, q => catalog.search(q));
        return decideTopics(model, turns, history.previous, candidates, history.deferred.length);
      },
      async save({ groups }) {
        if (!groups.length) return;
        await storage.save(groups.map(({ id, title, scope, facts }) => ({
          id, title, scope,
          facts: facts.map(({ text, entities, source: { id, sessionId, timestamp } }) => ({
            text, entities, source: { id, sessionId, timestamp },
          })),
        })));
      },
    };
  }, topics);

  const memory: MemoryProvider = {
    async recall(scope, query, history, expand) {
      try {
        return publicMemory(await recallContext(store(scope), query, history, expand));
      } catch { return ""; }
    },
    async getSnapshot(userId, scopeType, options) {
      try {
        if (scopeType === "side") {
          const raw = await untilAborted(redis.get(replyStyleKey(prefix, userId)), AbortSignal.timeout(1500));
          return readReplyStyle(raw);
        }
        return publicMemory(await snapshot(store({ id: "", userId, scopeType }), "用户当前的偏好、约束、重要决定和未完成的计划", 1500));
      } catch (error) {
        if (options?.throwOnError) throw error;
        return "";
      }
    },
    ingestTurnAsync(scope, userText, assistantText, source) {
      const key = memoryKey(prefix, scope);
      queue.enqueue(key, {
        id: source?.messageId ?? crypto.randomUUID(), sessionId: scope.id, scopeType: scope.scopeType,
        timestamp: new Date().toISOString(), ...(source?.priorReply && { priorReply: source.priorReply }),
        user: userText.slice(0, 8000), assistant: assistantText.slice(0, 2000), explicit: source?.explicit ?? false,
      });
    },
    async flush(scope) { await queue.flush(memoryKey(prefix, scope)); },
  };

  return { ...memory, startTopicProcessing: queue.start, drain: queue.drain };
}
