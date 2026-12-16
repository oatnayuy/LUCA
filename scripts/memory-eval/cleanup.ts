import type Redis from "ioredis";

export async function cleanTopicQueue(redis: Redis, prefix: string) {
  if (!/^(hs-eval|history|topics)-[a-f0-9-]{36}$/.test(prefix)) throw new Error("Expected isolated trial");
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", prefix + ":topics:*", "COUNT", 100);
    if (keys.length) await redis.del(...keys);
    cursor = next;
  } while (cursor !== "0");
}
