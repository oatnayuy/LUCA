import { memoryVisible } from "../db/schema";
import { and, asc, desc, eq, inArray, isNull, notLike } from "drizzle-orm";
import type Redis from "ioredis";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { verify } from "hono/jwt";
import { streamSSE } from "hono/streaming";
import type { SSEStreamingApi } from "hono/streaming";
import { z } from "zod";
import { preference, setCare } from "../proactive/care";
import { asyncTasks, followUps, inboxEvents, messages, proactiveDeliveries, sessions } from "../db/schema";
import { eventChannel } from "../workers/queue";
import { createDebouncer } from "./debouncer";
import { createGenerator } from "./generate";
import { readDeltas, streamKeys } from "./streamBuffer";

const scope = z.discriminatedUnion("scopeType", [
  z.object({ scopeType: z.literal("main"), scopeId: z.literal("default").optional() }),
  z.object({ scopeType: z.literal("side"), scopeId: z.string().min(1).max(160).refine((s) => s.trim().length > 0 && !s.includes("\0")) }),
]);

const chatInput = z.object({
  scope,
  text: z.string().refine((text) => text.trim().length > 0 && Buffer.byteLength(text) <= 8192),
});
const jwtClaims = z.object({
  sub: z.string().regex(/^[A-Za-z0-9_.:@-]{1,128}$/),
  aud: z.literal("luca"),
  exp: z.number().int(),
});
const generationId = z.uuid();
const sseCursor = z.string().regex(/^\d{1,19}-\d{1,19}$/);
const ackInput = z.object({
  taskIds: z.array(z.uuid()).max(100).default([]), messageIds: z.array(z.uuid()).max(100).default([]),
}).refine(v => v.taskIds.length + v.messageIds.length > 0);
const taskFields = {
  id: asyncTasks.id, sourceSessionId: asyncTasks.sourceSessionId, title: asyncTasks.title,
  taskType: asyncTasks.taskType, status: asyncTasks.status, resultSummary: asyncTasks.resultSummary,
  updatedAt: asyncTasks.updatedAt,
};
const rateLimit = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return count
`;

function taskSignals(redis: Redis, prefix: string) {
  const subscribers = new Map<string, Set<() => void>>();
  const subscription = redis.duplicate({ enableOfflineQueue: true });
  subscription.on("error", () => console.error("task_subscription_error"));
  subscription.on("pmessage", (_pattern, channel: string) => {
    for (const wake of subscribers.get(channel) ?? []) wake();
  });
  void subscription.psubscribe(eventChannel(prefix, "*")).catch(() => console.error("task_subscribe_failed"));

  return {
    observe(userId: string) {
      const channel = eventChannel(prefix, userId);
      let callbacks = subscribers.get(channel);
      if (!callbacks) subscribers.set(channel, callbacks = new Set());
      let dirty = true;
      let wake: (() => void) | undefined;
      const listener = () => { dirty = true; wake?.(); };
      callbacks.add(listener);
      return {
        changed() {
          const result = dirty;
          dirty = false;
          return result;
        },
        async wait(ms: number) {
          if (dirty) return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await new Promise<void>((resolve) => { wake = resolve; timer = setTimeout(resolve, ms); });
          } finally {
            clearTimeout(timer);
            wake = undefined;
          }
        },
        close() {
          callbacks.delete(listener);
          if (!callbacks.size) subscribers.delete(channel);
          wake?.();
        },
      };
    },
    close: () => subscription.disconnect(),
  };
}

type Auth = { Variables: { userId: string } };

export function createGateway(options: Parameters<typeof createGenerator>[0] & { authSecret: string; debounceMs?: number }) {
  const { db, prefix, redis } = options;
  const { generate, warmSnapshot } = createGenerator(options);
  const debounce = createDebouncer(redis, prefix, generate, options.debounceMs);
  const signals = taskSignals(redis, prefix);
  const app = new Hono<Auth>();
  app.use("*", async (c, next) => {
    const authorization = c.req.header("authorization");
    if (!authorization?.startsWith("Bearer ")) return c.json({ error: "unauthorized" }, 401);
    const claims = await verify(authorization.slice(7), options.authSecret, "HS256").catch(() => null);
    const identity = jwtClaims.safeParse(claims);
    if (!identity.success || identity.data.exp <= Date.now() / 1000) return c.json({ error: "unauthorized" }, 401);
    c.set("userId", identity.data.sub);
    c.header("Cache-Control", "no-store");
    const isChat = c.req.path === "/chat/stream" && c.req.method === "POST";
    let count = 0;
    try {
      count = Number(await redis.eval(rateLimit, 1, `${prefix}:rate:${isChat ? "chat" : "read"}:${identity.data.sub}`));
    } catch {
      console.warn("rate_limit_unavailable", { path: c.req.routePath });
    }
    if (count > (isChat ? 24 : 180)) {
      c.header("Retry-After", "60");
      return c.json({ error: "rate_limited" }, 429);
    }
    await next();
  });

  app.onError((_error, c) => {
    console.error("gateway_request_failed", { path: c.req.routePath, method: c.req.method });
    return c.json({ error: "service_unavailable" }, 503);
  });
  const limitBody = bodyLimit({ maxSize: 16_384 });

  app.get("/care", async c => {
    const [main] = await db.select().from(sessions).where(and(eq(sessions.userId, c.get("userId")),
      eq(sessions.scopeType, "main")));
    const available = options.proactive?.enabled && options.proactive.discovery?.enabled &&
      options.proactive.discovery.mode === "care";
    return c.json({ available: !!available, enabled: !!(main && await preference(db, prefix, main.id)) });
  });
  app.post("/care", limitBody, async c => {
    const input = z.strictObject({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_preference" }, 400);
    const { enabled } = input.data;
    if (enabled && (!options.proactive?.enabled || !options.proactive.discovery?.enabled ||
      options.proactive.discovery.mode !== "care")) return c.json({ error: "care_unavailable" }, 409);
    const userId = c.get("userId");
    await db.transaction(async tx => {
      if (enabled) await tx.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).onConflictDoNothing();
      const [main] = await tx.select().from(sessions).where(and(eq(sessions.userId, userId),
        eq(sessions.scopeType, "main"))).for("update");
      if (main) await setCare(tx, prefix, main.id, enabled);
    });
    return c.json({ enabled });
  });

  function inbox(userId: string, sessionId?: string) {
    return db.select(taskFields).from(inboxEvents).innerJoin(asyncTasks, eq(inboxEvents.taskId, asyncTasks.id))
      .where(and(eq(inboxEvents.userId, userId), isNull(asyncTasks.notifiedAt),
        sessionId ? eq(asyncTasks.sourceSessionId, sessionId) : undefined))
      .orderBy(asc(inboxEvents.seq)).limit(100);
  }

  function deliveries(userId: string, sessionId?: string) {
    return db.select({ id: messages.id, sessionId: messages.sessionId, content: messages.content,
      source: followUps.source, createdAt: messages.createdAt, followUpId: proactiveDeliveries.followUpId })
      .from(proactiveDeliveries).innerJoin(followUps, eq(proactiveDeliveries.followUpId, followUps.id))
      .innerJoin(messages, eq(messages.id, proactiveDeliveries.messageId))
      .innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .where(and(memoryVisible, eq(sessions.userId, userId), isNull(proactiveDeliveries.acknowledgedAt),
        sessionId ? eq(sessions.id, sessionId) : notLike(followUps.key, "care:%"))).orderBy(asc(messages.seq)).limit(100);
  }

  function eventStream(c: Context<Auth>, generation?: { id: string; sessionId: string; cursor: string }) {
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream: SSEStreamingApi) => {
      const updates = signals.observe(c.get("userId"));
      stream.onAbort(updates.close);
      let seen = new Set<string>();
      let lastInbox = 0;
      let lastHeartbeat = Date.now();
      let cursor = generation?.cursor ?? "0-0";

      try {
        if (generation) {
          await stream.writeSSE({ event: "ready", data: JSON.stringify({
            generationId: generation.id, sessionId: generation.sessionId,
          }) });
        } else {
          await stream.writeSSE({ event: "ready", data: "{}" });
        }
        while (!stream.aborted) {
          if (generation) {
            const changes = await readDeltas(redis, prefix, generation.id, cursor);
            for (const change of changes) {
              if (stream.aborted) return;
              await stream.writeSSE({ event: change.type, data: change.data, id: change.id });
              cursor = change.id;
              if (change.type !== "delta") return;
            }
            if (!changes.length) {
              const keys = streamKeys(prefix, generation.id);
              const [owner, terminalId, started] = await redis.hmget(keys.meta, "userId", "terminalId", "streamStarted");
              if (!owner) return;
              if (terminalId) {
                const [time, sequence] = cursor.split("-").map(BigInt);
                const [endTime, endSequence] = terminalId.split("-").map(BigInt);
                if (time > endTime || (time === endTime && sequence >= endSequence)) return;
              }
              if ((terminalId || started || cursor !== "0-0") && !await redis.exists(keys.stream)) return;
            }
          }
          const now = Date.now();
          if (updates.changed() || now - lastInbox >= 2000) {
            const [entries, notifications] = await Promise.all([
              inbox(c.get("userId"), generation?.sessionId), deliveries(c.get("userId"), generation?.sessionId),
            ]);
            for (const message of notifications) {
              if (!seen.has(message.id)) await stream.writeSSE({ event: "proactive", data: JSON.stringify(message) });
            }
            for (const entry of entries) {
              if (!seen.has(entry.id)) {
                if (stream.aborted) return;
                await stream.writeSSE({ event: "task", data: JSON.stringify(entry) });
              }
            }
            seen = new Set([...entries, ...notifications].map(({ id }) => id));
            lastInbox = now;
          }
          if (now - lastHeartbeat >= 10_000) {
            await stream.write(": keep-alive\n\n");
            lastHeartbeat = now;
          }
          await updates.wait(generation ? 75 : 2000);
        }
      } catch {
        if (!stream.aborted) {
          console.error("sse_read_failed", { generationId: generation?.id });
          await stream.writeSSE({ event: "error", data: JSON.stringify({ error: "reconnect" }) });
        }
      } finally {
        updates.close();
      }
    });
  }

  app.post("/chat/stream", limitBody, async (c) => {
    const input = chatInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_chat_input" }, 400);
    const { scope: selected, text } = input.data;
    const userId = c.get("userId");
    if (!await options.guardrails.input(text, userId)) return c.json({ error: "input_blocked" }, 422);

    const key = { userId, scopeType: selected.scopeType, scopeId: selected.scopeId ?? "default" };
    const [created] = await db.insert(sessions).values(key).onConflictDoNothing({
      target: [sessions.userId, sessions.scopeType, sessions.scopeId],
    }).returning();
    const session = created ?? (await db.select().from(sessions).where(and(
      eq(sessions.userId, userId), eq(sessions.scopeType, key.scopeType), eq(sessions.scopeId, key.scopeId),
    )))[0];
    const id = await debounce.submit(session.id, userId, text);
    if (!id) return c.json({ error: "chat_batch_full" }, 429);
    void warmSnapshot(session);
    return eventStream(c, { id, sessionId: session.id, cursor: "0-0" });
  });

  app.get("/chat/stream", async (c) => {
    const id = generationId.safeParse(c.req.query("generationId"));
    const cursor = sseCursor.safeParse(c.req.header("last-event-id") ?? c.req.query("lastEventId") ?? "0-0");
    if (!id.success || !cursor.success) return c.json({ error: "invalid_stream_cursor" }, 400);
    const [owner, sessionId] = await redis.hmget(streamKeys(prefix, id.data).meta, "userId", "sessionId");
    if (owner !== c.get("userId") || !sessionId) return c.json({ error: "generation_not_found" }, 404);
    return eventStream(c, { id: id.data, sessionId, cursor: cursor.data });
  });

  app.get("/events", (c) => eventStream(c));
  app.get("/inbox", async (c) => {
    const userId = c.get("userId");
    return c.json({ events: await inbox(userId), messages: await deliveries(userId, z.uuid().safeParse(c.req.query("sessionId")).data) });
  });
  app.post("/inbox/ack", limitBody, async (c) => {
    const input = ackInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_ack_input" }, 400);
    const { taskIds, messageIds } = input.data;
    const userId = c.get("userId"), now = new Date();
    const result = await db.transaction(async tx => {
      const tasks = taskIds.length ? await tx.update(asyncTasks).set({ notifiedAt: now }).where(and(
        isNull(asyncTasks.followUpId), eq(asyncTasks.userId, userId), inArray(asyncTasks.id, taskIds),
        isNull(asyncTasks.notifiedAt), inArray(asyncTasks.status, ["completed", "failed", "cancelled"]),
      )).returning({ id: asyncTasks.id }) : [];
      const acknowledged = tasks.map(task => task.id);
      if (!messageIds.length) return { acknowledged };
      const owned = tx.select({ id: messages.id }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
        .where(and(eq(sessions.userId, userId), inArray(messages.id, messageIds)));
      const seen = await tx.update(proactiveDeliveries).set({ acknowledgedAt: now })
        .where(and(inArray(proactiveDeliveries.messageId, owned), isNull(proactiveDeliveries.acknowledgedAt)))
        .returning({ id: proactiveDeliveries.messageId });
      return { acknowledged, acknowledgedMessages: seen.map(m => m.id) };
    });
    return c.json(result);
  });
  app.get("/tasks", async (c) => {
    const tasks = await db.select(taskFields).from(asyncTasks).where(and(eq(asyncTasks.userId, c.get("userId")), isNull(asyncTasks.followUpId)))
      .orderBy(desc(asyncTasks.createdAt), desc(asyncTasks.id)).limit(100);
    return c.json({ tasks });
  });

  return {
    app,
    async close() {
      signals.close();
      await debounce.close();
    },
  };
}
