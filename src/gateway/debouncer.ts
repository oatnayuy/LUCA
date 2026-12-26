import type Redis from "ioredis";
import { replaySeconds, streamKeys } from "./streamBuffer";
import type { Terminal } from "./streamBuffer";

const leaseMs = 10_000;
const concurrency = 32;
const clock = "local t = redis.call('TIME'); local now = t[1] * 1000 + math.floor(t[2] / 1000); ";

const submit = clock + `
local id = redis.call('GET', KEYS[1])
if redis.call('LLEN', KEYS[2]) >= 64 then return false end
if not id then
  id = ARGV[2]
  redis.call('SET', KEYS[1], id, 'EX', ARGV[5])
  redis.call('HSET', KEYS[4], 'userId', ARGV[3], 'sessionId', ARGV[1])
  redis.call('EXPIRE', KEYS[4], ARGV[5])
end
redis.call('RPUSH', KEYS[2], ARGV[4])
redis.call('EXPIRE', KEYS[2], ARGV[5])
redis.call('EXPIRE', KEYS[1], ARGV[5])
redis.call('ZADD', KEYS[3], now + ARGV[6], ARGV[1])
return id
`;

const claim = clock + `
if redis.call('EXISTS', KEYS[1]) == 1 then return false end
local id = redis.call('GET', KEYS[2])
local recovering = 1
if not id then
  redis.call('ZREM', KEYS[6], ARGV[1])
  local deadline = redis.call('ZSCORE', KEYS[5], ARGV[1])
  if not deadline or tonumber(deadline) > now then return false end
  redis.call('ZREM', KEYS[5], ARGV[1])
  id = redis.call('GET', KEYS[3])
  if not id or redis.call('EXISTS', KEYS[4]) == 0 then return false end
  redis.call('RENAME', KEYS[4], ARGV[5] .. id)
  redis.call('DEL', KEYS[3])
  redis.call('SET', KEYS[2], id, 'EX', ARGV[4])
  recovering = 0
end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
redis.call('ZADD', KEYS[6], now + ARGV[3], ARGV[1])
return {id, recovering, redis.call('LRANGE', ARGV[5] .. id, 0, -1)}
`;

const heartbeat = clock + `
if redis.call('GET', KEYS[1]) ~= ARGV[2] then return -1 end
redis.call('PEXPIRE', KEYS[1], ARGV[3])
redis.call('ZADD', KEYS[3], now + ARGV[3], ARGV[1])
local deadline = redis.call('ZSCORE', KEYS[2], ARGV[1])
return (deadline and tonumber(deadline) <= now) and 1 or 0
`;

const deltaScript = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return false end
local id = redis.call('XADD', KEYS[2], '*', 'type', 'delta', 'data', ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[3])
redis.call('HSET', KEYS[3], 'streamStarted', '1')
return id
`;

const release = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return false end
local id = redis.call('XADD', KEYS[2], '*', 'type', ARGV[2], 'data', ARGV[3])
redis.call('HSET', KEYS[3], 'terminalId', id)
redis.call('EXPIRE', KEYS[2], ARGV[5])
redis.call('EXPIRE', KEYS[3], ARGV[5])
redis.call('DEL', KEYS[1], KEYS[4], KEYS[5])
redis.call('ZREM', KEYS[6], ARGV[4])
return id
`;

export type Generation = {
  claimStarted?: number;
  claimEnded?: number;
  id: string;
  sessionId: string;
  text: string;
  recovering: boolean;
  signal: AbortSignal;
  assertOwner(): Promise<void>;
  memoryRequest?: () => void;
  delta(text: string): Promise<void>;
};

export function generationKeys(prefix: string, sessionId: string) {
  return {
    pending: `${prefix}:pending:${sessionId}`, list: `${prefix}:debounce:${sessionId}`,
    lease: `${prefix}:lease:${sessionId}`, processing: `${prefix}:processing:${sessionId}`,
  };
}

export function createDebouncer(redis: Redis, prefix: string, generate: (job: Generation) => Promise<Terminal>, debounceMs = 1200) {
  const due = `${prefix}:debounce:due`;
  const running = `${prefix}:debounce:running`;
  const batchPrefix = `${prefix}:batch:`;
  const active = new Map<string, { token: string; controller: AbortController; work?: Promise<void> }>();
  let checking = false;
  let stopped = false;
  let tickWork: Promise<void> | undefined;

  async function launch(sessionId: string) {
    const token = crypto.randomUUID();
    const controller = new AbortController();
    const local = { token, controller, work: undefined as Promise<void> | undefined };
    active.set(sessionId, local);
    const { lease: leaseKey, processing: processingKey, pending, list } = generationKeys(prefix, sessionId);
    try {
      const claimStarted = performance.now();
      const result = await redis.eval(claim, 6,
        leaseKey, processingKey, pending, list, due, running,
        sessionId, token, leaseMs, replaySeconds, batchPrefix,
      ) as [string, 0 | 1, string[]] | null;
      if (!result) return;
      const [id, recovering, parts] = result;
      const { meta, stream } = streamKeys(prefix, id);
      let accepted = false;
      const terminal = await generate({
        memoryRequest() { accepted = true; },
        claimStarted, claimEnded: performance.now(),
        id, sessionId, text: parts.join("\n"), recovering: Boolean(recovering), signal: controller.signal,
        async assertOwner() {
          if (await redis.get(leaseKey) !== token) throw new Error("Generation lease lost");
        },
        async delta(text) {
          if (!await redis.eval(deltaScript, 3, leaseKey, stream, meta, token, JSON.stringify({ text }), replaySeconds)) {
            throw new Error("Generation lease lost");
          }
        },
      });
      await redis.eval(release, 6, leaseKey, stream, meta, processingKey, batchPrefix + id, running,
        token, terminal, JSON.stringify({ generationId: id, status: terminal,
          ...(accepted && terminal === "done" ? { memory: { id, status: "accepted" } } : {}) }), sessionId, replaySeconds);
    } catch {
      // Leave the batch in Redis. An expired lease is recovered without rerunning model tools.
      console.error("generation_lease_failed", { sessionId });
    } finally {
      active.delete(sessionId);
    }
  }

  async function tick() {
    if (checking || stopped) return;
    checking = true;
    try {
      const pulse = redis.pipeline();
      const sessionIds = [...active.keys()];
      for (const id of sessionIds) {
        pulse.eval(heartbeat, 3, generationKeys(prefix, id).lease, due, running, id, active.get(id)!.token, leaseMs);
      }
      const [ready, stale] = await redis.eval(clock + `
return {
  redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, 128),
  redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now, 'LIMIT', 0, 128)
}
`, 2, due, running) as [string[], string[]];
      if (sessionIds.length) {
        (await pulse.exec())?.forEach(([error, takeover], i) => {
          if (!error && takeover !== 0) active.get(sessionIds[i])?.controller.abort();
        });
      }
      if (stopped) return;
      for (const sessionId of new Set([...stale, ...ready])) {
        if (active.size >= concurrency) break;
        if (!active.has(sessionId)) {
          const work = launch(sessionId);
          active.get(sessionId)!.work = work;
        }
      }
    } catch {
      console.error("debounce_poll_failed");
    } finally {
      checking = false;
    }
  }

  const timer = setInterval(() => { if (!checking) tickWork = tick(); }, 75);
  timer.unref();
  return {
    async submit(sessionId: string, userId: string, text: string) {
      const id = crypto.randomUUID();
      const { pending, list } = generationKeys(prefix, sessionId);
      return redis.eval(submit, 4, pending, list, due, streamKeys(prefix, id).meta,
        sessionId, id, userId, text, replaySeconds, debounceMs) as Promise<string | null>;
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      await tickWork;
      for (const { controller } of active.values()) controller.abort();
      await Promise.allSettled([...active.values()].map(({ work }) => work));
    },
  };
}
