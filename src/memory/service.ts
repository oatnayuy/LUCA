import { personal } from "./review/signals";
import { reviewRuntime } from "./review/runtime";
import { eraser } from "./forget";
import { staleInputs } from "./barrier";
import type { LanguageModel } from "ai";
import type Redis from "ioredis";
import { untilAborted } from "../llm/abort";
import type { MemoryProvider, MemorySession } from "./interface";
import { readReplyStyle } from "./replyStyle";
import { legacyMemoryKey, memoryKey, replyStyleKey } from "./scope";
import { recallContext, snapshot } from "./recall";
import { publicMemory } from "./evidence";
import { extractFacts } from "./topics";
import type { FactWrite, MemoryAdapter } from "./store";
import { memoryOrganizer, type OrganizerConfig } from "./pages/organizer";
import { topicQueue } from "./topicQueue";
import type { QueueOptions } from "./topicQueue";

export type MemoryOptions = {
  adapter: MemoryAdapter;
  prefix: string;
  redis: Pick<Redis, "get" | "eval">;
  topics?: Omit<QueueOptions, "organizer"> & {
    recover?: (ingest: MemoryProvider["ingestTurnAsync"]) => Promise<void>;
  };
  organizer?: OrganizerConfig;
  model: LanguageModel;
};

// Never pass the original dialogue, assistant response or projection to storage.
function forStorage({ text, entities, source: { id, sessionId, timestamp } }: FactWrite): FactWrite {
  return { text, entities, source: { id, sessionId, timestamp } };
}

export function createMemoryService({ adapter, prefix, redis, model, topics, organizer }: MemoryOptions) {
  const deletion = organizer && eraser(organizer, prefix, redis, model, adapter);
  const store = (scope: MemorySession) => adapter(memoryKey(prefix, scope));
  const queue = topicQueue(redis, prefix, partition => {
    const storage = adapter(partition);
    return {
      reconcile: storage.reconcile,
      plan(turns, history) {
        return extractFacts(model, turns, history.previous, history.deferred.length, !!organizer?.review, !!organizer);
      },
      async save({ facts, groups }) {
        if (facts !== undefined) {
          if (facts.length) await storage.saveFacts(facts.map(f => ({ ...forStorage(f),
            ...(f.facet && {facet:f.facet}), ...(organizer?.review && (f.reviewed || (!f.source.scopeType && personal(f.source.user))) && { reviewed: true }) })));
          return;
        }
        if (groups.length) await storage.save(groups.map(({ id, title, scope, facts }) => ({
          id, title, scope, facts: facts.map(forStorage),
        })));
      },
    };
  }, { ...topics, stale: organizer && ((bank, turns) => staleInputs(organizer.db, bank, turns)),
    organizer: organizer && memoryOrganizer(organizer, prefix, redis, model,
    (...args) => memory.ingestTurnAsync(...args)) });

  const memory: MemoryProvider = {
    review: organizer?.review && reviewRuntime(organizer, prefix, redis, model),
    ...(deletion && { async forget(owner, id, text, signal, check) {
      await queue.flush(memoryKey(prefix, owner));
      return deletion.forget(owner, id, text, signal, check);
    } }),
    async recall(scope, query, history, expand, throwOnError) {
      try {
        return publicMemory(await recallContext(store(scope), query, history, expand));
      } catch (error) { if (throwOnError) throw error; return ""; }
    },
    async getRevision(scope) {
      return await redis.get(prefix + ":topics:" + memoryKey(prefix, scope) + ":revision") ?? "0";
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
      if (source?.control && source.goal === "organize" && source.messageId && !source.noPage && organizer) {
        const root = prefix + ":topics:";
        const job = { control: true, id: source.messageId, sessionId: scope.id, goal: source.goal,
          user: userText, documents: [], attempts: 0, deferred: false };
        void redis.eval(`
          if redis.call('set',KEYS[1],1,'NX','EX',604800) then
            redis.call('rpush',KEYS[2],ARGV[1]); redis.call('zadd',KEYS[3],0,ARGV[2])
          end`, 3, root + key + ":control:" + job.id, root + key + ":pages", root + "pages:due",
          JSON.stringify(job), key).catch(() => console.warn("page_control_enqueue_failed"));
        return;
      }
      queue.enqueue(key, {
        ...(source?.previous && { previous: source.previous }),
        ...(source?.observation && { observation: source.observation }),
        id: source?.messageId ?? crypto.randomUUID(), sessionId: scope.id, scopeType: scope.scopeType,
        timestamp: source?.timestamp ?? new Date().toISOString(), ...(source?.priorReply !== undefined && { priorReply: source.priorReply }),
        ...(source?.goal && { goal: source.goal }), ...(source?.noPage && { noPage: true }),
        ...(userText.length > 8000 && { truncated: true }),
        user: userText.slice(0, 8000), assistant: assistantText.slice(0, 2000), explicit: source?.explicit ?? false,
      }, legacyMemoryKey(prefix, scope));
    },
    async flush(scope) { await queue.flush(memoryKey(prefix, scope)); },
  };

  const recover = topics?.recover;
  return { ...memory, startTopicProcessing: () => queue.start(async () => {
    await recover?.(memory.ingestTurnAsync);
    await deletion?.recover();
  }), drain: queue.drain };
}
