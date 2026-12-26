import { fixtureRegistry } from "./taskRegistry";
import { asc, eq } from "drizzle-orm";
import { sign } from "hono/jwt";
import { connectDatabase } from "../db";
import { asyncTasks, inboxEvents, messages, sessions } from "../db/schema";
import type { Guardrails } from "../gateway/guardrails";
import { guardrails } from "../gateway/guardrails";
import { createGateway } from "../gateway/http";
import type { ModelV4 } from "../llm/provider";
import type { MemoryProvider } from "../memory/interface";
import { connectRedis, taskQueue } from "../workers/queue";

const authSecret = "local-integration-test-only-secret-luca";
export const main = { scopeType: "main" } as const;

export async function gatewayFixture(model: ModelV4, memory: MemoryProvider = {
  async recall() { return ""; }, async getSnapshot() { return ""; },
  ingestTurnAsync() {},
  async flush() {},
}, filters: Guardrails = guardrails, debounceMs?: number,
  config: Partial<Pick<Parameters<typeof createGateway>[0], "proactive" | "sideStyle" | "memoryPages" | "allowedSideRooms" | "onTiming" | "threshold" | "keepRecentTokens" | "summarize" | "models">> & { idleTimeout?: number } = {}) {
  const { idleTimeout, ...gatewayConfig } = config;
  const env = {
    REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:16391",
    REDIS_PREFIX: `test-${crypto.randomUUID()}`,
  };
  const { db, close } = connectDatabase(process.env.TEST_DATABASE_URL ?? "postgres://luca:luca@127.0.0.1:15491/luca");
  const userId = crypto.randomUUID();
  const redis = connectRedis(env);
  const tasks = taskQueue(env, redis, fixtureRegistry);
  await tasks.queue.waitUntilReady();

  const servers: Array<{ server: ReturnType<typeof Bun.serve>; gateway: ReturnType<typeof createGateway> }> = [];
  const limits = { threshold: config.threshold ?? 80_000, keepRecentTokens: config.keepRecentTokens ?? 20_000 };
  function addServer() {
    const gateway = createGateway({
      db, redis, prefix: env.REDIS_PREFIX, memory, models: { primary: model, fallback: model },
      summarize: () => async () => "Summary",
      dispatch: tasks.dispatch, guardrails: filters, allowPing: true, authSecret, debounceMs, ...gatewayConfig,
      get threshold() { return limits.threshold; },
      get keepRecentTokens() { return limits.keepRecentTokens; },
    });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout, fetch: gateway.app.fetch });
    servers.push({ gateway, server });
    return server.url;
  }
  const url = addServer();
  const headersFor = async (id = userId) => ({
    Authorization: `Bearer ${await sign({ sub: id, aud: "luca", exp: Math.floor(Date.now() / 1000) + 120 }, authSecret, "HS256")}`,
    "Content-Type": "application/json",
  });
  const headers = await headersFor();

  return {
    env, db, userId, redis, tasks, addServer, headersFor,
    // All consumers of the fixture queue must use the same limits. Change them only between turns.
    async withCompaction<T>(next: typeof limits, work: () => Promise<T>) {
      const previous = { ...limits };
      Object.assign(limits, next);
      try { return await work(); } finally { Object.assign(limits, previous); }
    },
    get(path: string, customHeaders = headers) { return fetch(new URL(path, url), { headers: customHeaders }); },
    post(path: string, input: object, serverUrl = url, requestHeaders = headers) {
      return fetch(new URL(path, serverUrl), { method: "POST", headers: requestHeaders, body: JSON.stringify(input) });
    },
    rows(sessionId: string) {
      return db.select().from(messages).where(eq(messages.sessionId, sessionId)).orderBy(asc(messages.seq));
    },
    async close() {
      await Promise.all(servers.map(async ({ gateway, server }) => {
        await server.stop(true);
        await gateway.close();
      }));
      await tasks.queue.obliterate({ force: true });
      await tasks.queue.close();
      let cursor = "0";
      do {
        const [next, keys] = await redis.scan(cursor, "MATCH", `${env.REDIS_PREFIX}:*`, "COUNT", 100);
        if (keys.length) await redis.del(...keys);
        cursor = next;
      } while (cursor !== "0");
      redis.disconnect();
      await db.delete(inboxEvents).where(eq(inboxEvents.userId, userId));
      await db.delete(asyncTasks).where(eq(asyncTasks.userId, userId));
      for (const { id } of await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))) {
        await db.delete(messages).where(eq(messages.sessionId, id));
      }
      await db.delete(sessions).where(eq(sessions.userId, userId));
      await close();
    },
  };
}

export function sse(response: Response) {
  if (!response.ok || !response.body) throw new Error(`SSE request failed: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(event: string) {
      for (;;) {
        const border = buffer.indexOf("\n\n");
        if (border < 0) {
          const next = await reader.read();
          if (next.done) throw new Error(`SSE ended while waiting for ${event}`);
          buffer += decoder.decode(next.value, { stream: true });
          continue;
        }
        const frame = buffer.slice(0, border);
        buffer = buffer.slice(border + 2);
        const lines = frame.split("\n");
        const type = lines.find((line) => line.startsWith("event: "))?.slice(7);
        if (type === event) {
          return { id: lines.find((line) => line.startsWith("id: "))?.slice(4),
            data: JSON.parse(lines.find((line) => line.startsWith("data: "))!.slice(6)) };
        }
        if (["done", "interrupted", "failed", "error"].includes(type ?? "")) {
          throw new Error(`SSE emitted ${type} while waiting for ${event}`);
        }
      }
    },
    close: () => reader.cancel(),
  };
}
