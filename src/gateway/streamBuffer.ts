import type Redis from "ioredis";

export const replaySeconds = 60 * 60 * 24;
export type Terminal = "done" | "interrupted" | "failed";

export function streamKeys(prefix: string, generationId: string) {
  return { meta: `${prefix}:generation:${generationId}`, stream: `${prefix}:stream:${generationId}` };
}

export async function readDeltas(redis: Redis, prefix: string, id: string, cursor: string) {
  const { stream } = streamKeys(prefix, id);
  const entries = await redis.xrange(stream, `(${cursor}`, "+", "COUNT", 128);
  return entries.map(([eventId, [, type, , data]]) => ({ id: eventId, type, data }));
}

export async function recoveredText(redis: Redis, prefix: string, id: string) {
  const entries = await redis.xrange(streamKeys(prefix, id).stream, "-", "+");
  return entries.filter(([, [, type]]) => type === "delta")
    .map(([, [, , , data]]) => String(JSON.parse(data).text)).join("");
}
