import { sessions, messages } from "../../src/db/schema";
import { createHindsightMemory } from "../../src/memory/hindsight";
import { gatewayFixture } from "../../src/tests/gatewayFixture";
import { generated, MockLanguageModelV4 } from "../../src/tests/model";
import { runIdleCompaction } from "../../src/workers/cron";

// Keep the existing artifact name for historical reports. Only the model and Hindsight HTTP are simulated.
export async function profileRace() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/pages/tree")) return Response.json({ roots: [] });
    if (path.endsWith("/pages")) return Response.json({ page_id: crypto.randomUUID() });
    if (path.endsWith("/recall")) return Response.json({ results: [{ text: "以前喜欢详细段落" }] });
    return Response.json({ success: true });
  } });
  try {
    let brief = false;
    const model = new MockLanguageModelV4({ async doGenerate() {
      const style = { tone: null, detail: brief ? "concise" : "detailed", formatting: brief ? "bullets" : "paragraphs" };
      return generated({ type: "text", text: JSON.stringify({
        communication: [{ target: 0, title: "沟通偏好", scope: "回复风格",
          facts: [{ turn: 1, text: brief ? "简洁分点" : "详细段落", entities: [], style }] }],
        groups: [], ignore: [], defer: [],
      }) });
    } });
    const f = await gatewayFixture(model);
    try {
      const { redis, db, userId } = f, prefix = f.env.REDIS_PREFIX;
      const memory = createHindsightMemory({ redis, prefix, model, baseURL: server.url.origin });
      const [s] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default",
        updatedAt: new Date(Date.now() - 5 * 3600_000), lastEstimatedTokens: 601 }).returning();
      const common = { sessionId: s.id, status: "done" as const };
      await db.insert(messages).values([{ ...common, role: "user", content: "previous" },
        { ...common, role: "assistant", content: "answer" }, { ...common, role: "user", content: "latest" }]);
      const cases = [];
      for (const kind of ["lease", "pending", "during"]) {
        const guard = prefix + ":" + (kind === "pending" ? "pending" : "lease") + ":" + s.id;
        const start = model.doGenerateCalls.length;
        const publish = async (concise: boolean) => {
          brief = concise;
          memory.ingestTurnAsync(s, brief ? "以后简洁分点" : "以后详细分段", "收到");
          await memory.flush(s);
          return memory.getSnapshot(userId, "side");
        };
        const before = await publish(false);
        const update = async () => {
          await redis.set(guard, "online", "EX", 30);
          await publish(true);
        };
        if (kind !== "during") await update();
        let invoked = false;
        const counts = await runIdleCompaction({ db, redis, userIds: [userId], prefix, memory, threshold: 1001,
          keepRecentTokens: 1, summarize: () => async () => {
            invoked = true;
            if (kind === "during") await update();
            return "older summary";
          } });
        const final = await memory.getSnapshot(userId, "side");
        const calls = model.doGenerateCalls.length - start;
        cases.push({ kind, invoked, calls, counts, final, preserved: counts.busy === 1 && !counts.failed &&
          !counts.compacted && invoked === (kind === "during") && calls === 2 &&
          !!before && JSON.parse(before).detail === "detailed" && !!final &&
          JSON.parse(final).detail === "concise" && JSON.parse(final).formatting === "bullets" });
        await redis.del(guard);
      }
      return cases;
    } finally { await f.close(); }
  } finally { await server.stop(true); }
}
