import { visiblePages } from "./ownership";
import type { DreamMode } from "./dream";
import { pageControls } from "./controls";
import { blocked, hiddenPages, deniedDocuments } from "../barrier";
import type { Database } from "../../db";
import type Redis from "ioredis";
import { untilAborted } from "../../llm/abort";
import type { MemorySession } from "../interface";
import { memoryKey, memoryWriteLock } from "../scope";
import { connection, directory, initialize, ref,
  type Request } from "./catalog";
import { evidence, reviewKey } from "./evidence";

export { folders } from "./catalog";
export type { Folder, PageRef } from "./catalog";

type Options = {
  dreaming?: DreamMode; db?: Database; prefix: string; baseURL: string; apiKey?: string; redis: Pick<Redis, "eval" | "get">;
};
function deadline(ms: number, signal?: AbortSignal) {
  const timer = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timer]) : timer;
}

// Serialize folder initialization. Check the lease again at every side effect.
// The entire critical section expires well before the lease, even on cancellation.
export async function locked<T>(redis: Options["redis"], key: string, request: Request, signal: AbortSignal,
  run: (request: Request) => Promise<T>) {
  const token = crypto.randomUUID();
  const acquire = "return redis.call('set', KEYS[1], ARGV[1], 'NX', 'PX', 30000)";
  const release = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end";
  signal.throwIfAborted();
  while (!await untilAborted(redis.eval(acquire, 1, key, token), signal)) {
    await untilAborted(Bun.sleep(50), signal);
  }
  try {
    return await run(async (method, path, data, timeout) => {
      if (method !== "GET" && await untilAborted(redis.get(key), signal) !== token) throw new Error("Page lease lost");
      signal.throwIfAborted();
      return request(method, path, data, timeout);
    });
  } finally {
    await untilAborted(redis.eval(release, 1, key, token), AbortSignal.timeout(300)).catch(() => {});
  }
}

export function createMemoryPages({ dreaming = "off", db, prefix, baseURL, apiKey, redis }: Options) {
  return (session: MemorySession) => {
    const bank = memoryKey(prefix, session);
    const connect = (signal: AbortSignal) => connection(baseURL, apiKey, bank, signal);
    function change<T>(run: (request: Request, signal: AbortSignal) => Promise<T>, abort?: AbortSignal) {
      const signal = deadline(10_000, abort);
      return locked(redis, memoryWriteLock(prefix, bank), connect(signal), signal, request => run(request, signal));
    }

    return {
      controls: db ? (signal: AbortSignal) => pageControls(db, redis, prefix, bank, session.id, connect(signal), dreaming) : undefined,
      async initialize(signal?: AbortSignal) {
        await change(async request => initialize(request, await directory(request)), signal);
      },
      async list(signal?: AbortSignal) {
        const request = connect(deadline(2500, signal));
        const { pages } = await directory(request, true);
        if (!db) return pages.map(ref);
        return (await visiblePages(redis, prefix + ":topics:" + bank, pages, await hiddenPages(db, bank),
          { db, prefix, bank }, request)).map(ref);
      },
      async read(pageId: string, signal?: AbortSignal) {
        const timeout = deadline(4500, signal);
        const request = connect(timeout);
        const root = prefix + ":topics:" + bank;
        const revision = await untilAborted(redis.get(root + ":revision"), timeout).catch(() => undefined);
        const page = (await directory(request)).pages.find(p => p.pageId === pageId);
        if (!page || (db && !(await visiblePages(redis, root, [page], await hiddenPages(db, bank),
          { db, prefix, bank }, request)).length)) return { status: "not_found" } as const;
        const result = await evidence(request, bank, page, async (digest, progress) => {
          if (revision === undefined) return false;
          const key = reviewKey(prefix, bank, pageId);
          const ok = await untilAborted(redis.eval(`
            if redis.call('exists', KEYS[1]) == 1 or redis.call('llen', KEYS[5]) > 0 then return 0 end
            if (redis.call('get', KEYS[2]) or '0') ~= ARGV[2] then return 0 end
            if redis.call('get', KEYS[3]) ~= 'v5:' .. ARGV[1] then return 0 end
            local checked = redis.call('get', KEYS[4])
            if checked == 'advanced:' .. ARGV[3] then return 1 end
            if ARGV[4] == 'fresh' and checked == 'baseline:' .. ARGV[3] then return 1 end
            return 0`, 5, memoryWriteLock(prefix, bank), root + ":revision", key, key + ":checked",
            root + ":pages", digest, revision ?? "0", progress, page.stale ? "stale" : "fresh"), timeout).catch(() => 0);
          timeout.throwIfAborted();
          return ok === 1;
        });
        if (db && "facts" in result && result.facts) {
          const denied = await deniedDocuments(db, bank);
          if (result.facts.some(f => blocked(denied, f.documentId, f.factId, f.text))) return { status: "no_evidence" } as const;
        }
        return result;
      },
    };
  };
}

export type MemoryPages = ReturnType<typeof createMemoryPages>;
