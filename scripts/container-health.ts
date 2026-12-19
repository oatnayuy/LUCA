import { sign } from "hono/jwt";
import { connectRedis, taskQueue } from "../src/workers/queue";
import { readCoreEnv } from "../src/config/env";

async function gatewayReady() {
  const token = await sign({
    sub: "luca-health", aud: "luca", exp: Math.floor(Date.now() / 1000) + 30,
  }, process.env.AUTH_SECRET!, "HS256");
  const response = await fetch("http://127.0.0.1:3000/inbox", {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(3000),
  });
  return response.ok;
}

async function workerReady() {
  const env = readCoreEnv();
  const redis = connectRedis(env);
  const { queue } = taskQueue(env, redis);
  try {
    await queue.waitUntilReady();
    return await queue.getWorkersCount() > 0;
  } finally {
    await queue.close();
    redis.disconnect();
  }
}

const ready = process.argv[2] === "gateway" ? await gatewayReady() : await workerReady();
process.exit(ready ? 0 : 1);
