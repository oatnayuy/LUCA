import { afterAll } from "bun:test";
import Redis from "ioredis";
import { originalUserText } from "../context/untrusted";
import { generated, MockLanguageModelV4 } from "./model";

export function testTopicStore() {
  const keyPrefix = "test-" + crypto.randomUUID() + ":";
  const redis = new Redis(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:16391", { keyPrefix, lazyConnect: true });
  afterAll(async () => {
    try {
      if (redis.status !== "ready") return;
      let cursor = "0";
      do {
        const [next, keys] = await redis.scan(cursor, "MATCH", keyPrefix + "*", "COUNT", 100);
        if (keys.length) await redis.del(...keys.map(k => k.slice(keyPrefix.length)));
        cursor = next;
      } while (cursor !== "0");
    } finally { redis.disconnect(); }
  });
  return { eval: redis.eval.bind(redis), get: redis.get.bind(redis), set: redis.set.bind(redis) };
}

export function topicModel(style?: (turn: number, user: string) => object | undefined) {
  return new MockLanguageModelV4({ async doGenerate({ prompt }) {
    const user = prompt.at(-1)!;
    if (user.role !== "user" || user.content[0].type !== "text") throw new Error("Missing turns");
    const { turns } = JSON.parse(originalUserText(user.content[0].text));
    const facts = turns.map(({ turn, user }: { turn: number; user: string }) => ({ turn, text: user, entities: [] }));
    const changes = facts.flatMap((f: { turn: number; text: string }) => {
      const patch = style?.(f.turn, f.text);
      return patch ? [{ ...f, text: "Style change", style: patch }] : [];
    });
    return generated({ type: "text", text: JSON.stringify({
      communication: changes.length ? [{ target: 0, title: "Communication", scope: "Replies", facts: changes }] : [],
      groups: [{ target: 0, title: "Fixture", scope: "Test", facts }], ignore: [], defer: [],
    }) });
  } });
}

export function pageRoutes(request: Request) {
  const path = new URL(request.url).pathname;
  if (request.method === "PUT") return Response.json({});
  if (path.endsWith("/pages/tree")) return Response.json({ roots: [] });
  if (path.endsWith("/pages")) return Response.json({ page_id: crypto.randomUUID() });
}
