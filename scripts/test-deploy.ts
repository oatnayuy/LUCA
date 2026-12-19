// CI sends this file to Bun on stdin with /app/src as the working directory.
// Run only inside a disposable Compose project. No chat or model requests are needed.
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { sign } from "hono/jwt";
import { readGatewayEnv } from "../src/config/env";
import { connectDatabase } from "../src/db";
import { asyncTasks, inboxEvents, sessions } from "../src/db/schema";
import { connectRedis, taskQueue } from "../src/workers/queue";

const env = readGatewayEnv();
assert(new URL(env.DATABASE_URL).hostname === "postgres" && new URL(env.REDIS_URL).hostname === "redis",
  "Expected the bundled PostgreSQL and Redis services");
const userId = "deploy-" + crypto.randomUUID();
const token = await sign({ sub: userId, aud: "luca", exp: Math.floor(Date.now() / 1000) + 60 }, env.AUTH_SECRET, "HS256");
const url = `http://127.0.0.1:${env.PORT}/inbox`;
const deadline = AbortSignal.timeout(20_000);

async function inbox(ack?: string) {
  const response = await fetch(ack ? url + "/ack" : url, {
    method: ack ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: ack ? JSON.stringify({ taskIds: [ack] }) : undefined,
    signal: deadline, redirect: "error",
  });
  assert.equal(response.status, 200);
  return response.json();
}

// Also bound connection retries and cleanup if an infrastructure service goes away.
const watchdog = setTimeout(() => {
  console.error("Deployment check exceeded 30 seconds");
  process.exit(1);
}, 30_000);
const { db, close } = connectDatabase(env.DATABASE_URL);
const redis = connectRedis(env);
const { queue, dispatch } = taskQueue(env, redis);
try {
  await queue.waitUntilReady();
  assert.equal((await fetch(url, { signal: deadline, redirect: "error" })).status, 401);
  assert.deepEqual(await inbox(), { events: [], messages: [] });

  // A numeric receipt uses the registered count_text tool without generating text.
  const payload = { skill: "text_metrics", objective: "Count lines.", text: "one\ntwo",
    fields: ["lines"], deliverable: { format: "json" } };
  assert(dispatch.validate("run_skill", payload, "main"));
  const [session] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
  const [task] = await db.insert(asyncTasks).values({
    userId, sourceSessionId: session.id, title: "Deployment check", taskType: "run_skill", payload,
  }).returning();
  await dispatch.enqueue(task.id);

  let { events } = await inbox();
  while (!events.length) {
    await Bun.sleep(250);
    ({ events } = await inbox());
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].id, task.id);
  assert.equal(events[0].status, "completed");
  assert.deepEqual(JSON.parse(events[0].resultSummary), { lines: 2 });
  assert.deepEqual(await inbox(task.id), { acknowledged: [task.id] });
  assert.deepEqual(await inbox(task.id), { acknowledged: [] });
  assert.deepEqual(await inbox(), { events: [], messages: [] });
} finally {
  await db.transaction(async tx => {
    await tx.delete(inboxEvents).where(eq(inboxEvents.userId, userId));
    await tx.delete(asyncTasks).where(eq(asyncTasks.userId, userId));
    await tx.delete(sessions).where(eq(sessions.userId, userId));
  });
  await queue.close();
  redis.disconnect();
  await close();
  clearTimeout(watchdog);
}
console.log("Deployment check passed. Worker counted two lines and the gateway acknowledged the result once.");
