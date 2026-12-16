import { createHash } from "node:crypto";
import { Queue } from "bullmq";
import type Redis from "ioredis";
import { z } from "zod";

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const quietHours = z.object({
  start: clockTime, end: clockTime,
  timeZone: z.string().refine(zone => {
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
  }),
});
export const eventSchema = z.strictObject({
  userId: z.string().regex(/^[A-Za-z0-9_.:@-]{1,128}$/), triggerType: z.string().trim().min(1).max(100),
  eventKey: z.string().trim().min(1).max(256), payload: z.record(z.string(), z.json()).refine(
    value => Buffer.byteLength(JSON.stringify(value)) <= 8192),
  quietHours: quietHours.optional(),
  sessionId: z.uuid().optional(), skill: z.string().min(1).max(100).optional(),
});
export type TriggerEvent = z.infer<typeof eventSchema>;
export type Inspector = (emit: (event: TriggerEvent) => Promise<unknown>) => Promise<void>;

export function isQuiet(window: TriggerEvent["quietHours"], now: Date) {
  if (!window) return false;
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: window.timeZone, hourCycle: "h23",
    hour: "2-digit", minute: "2-digit" }).format(now);
  return window.start <= window.end ? time >= window.start && time < window.end : time >= window.start || time < window.end;
}

export const queueName = "proactive-triggers";
const retention = 7 * 86400;

export function createTriggerQueue(redis: Redis, prefix: string, name = queueName) {
  const queue = new Queue<{ event: TriggerEvent }>(name, { connection: redis, prefix: prefix + ":bull",
    defaultJobOptions: { attempts: 5, backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: { age: retention }, removeOnFail: { age: retention } } });
  queue.on("error", () => console.error("trigger_queue_error"));
  return {
    queue,
    async emitTriggerEvent(input: TriggerEvent) {
      const event = eventSchema.parse(input);
      const jobId = createHash("sha256").update(JSON.stringify([event.userId, event.eventKey, ...(event.sessionId ? [event.sessionId] : [])])).digest("hex");
      return queue.add("inspect", { event }, { jobId });
    },
  };
}
