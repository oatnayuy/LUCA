import type Redis from "ioredis";
import { mergeReplyStyle } from "./replyStyle";
import { styleKeyForPartition } from "./scope";
import type { Decision, History, Turn } from "./topics";
import type { MemoryStore } from "./store";

type Batch = { count: number; decision: Decision; next: History };
// Older pending plans stored the same stable topic ID under "tag". Never re-plan a partial write.
function readBatch(raw: string): Batch {
  const batch: Batch = JSON.parse(raw);
  for (const topic of [...batch.decision.candidates, ...batch.decision.groups]) {
    if (!topic.id && "tag" in topic && typeof topic.tag === "string") topic.id = topic.tag;
    if (!topic.id) throw new Error("Missing topic ID");
  }
  return batch;
}

type Processor = {
  reconcile?: MemoryStore["reconcile"];
  plan(turns: Turn[], history: History): Promise<Decision>;
  save(decision: Decision): Promise<void>;
};
export type QueueOptions = {
  record?: (partition: string, turns: Turn[], decision: Decision) => Promise<void>;
  onError?: (error: unknown) => void;
  batchSize?: number; delayMs?: number; onDecision?: (partition: string, decision: Decision) => void;
};

const append = `
  if not redis.call('set', KEYS[3], 1, 'NX', 'EX', 604800) then return 0 end
  local n = redis.call('rpush', KEYS[2], ARGV[2])
  local ready = n >= tonumber(ARGV[3]) or ARGV[4] == '1'
  redis.call('zadd', KEYS[1], 'LT', ready and ARGV[5] or ARGV[6], ARGV[1])
  return ready and 1 or 0`;

const claim = `
  if redis.call('llen', KEYS[2]) == 0 then
    redis.call('zrem', KEYS[1], ARGV[3])
    return {}
  end
  if not redis.call('set', KEYS[3], ARGV[1], 'NX', 'PX', ARGV[4]) then return nil end
  redis.call('zadd', KEYS[1], ARGV[5], ARGV[3])
  return {redis.call('get', KEYS[4]), redis.call('get', KEYS[5]), redis.call('lrange', KEYS[2], 0, ARGV[2]), redis.call('get', KEYS[6])}`;

// Keep the validated plan until all storage operations have succeeded.
// A remote write can have succeeded even if its HTTP response was lost.
const finish = `
  if redis.call('get', KEYS[3]) ~= ARGV[1] then return -1 end
  if ARGV[6] ~= '' then redis.call('set', KEYS[6], ARGV[6]) end
  if #ARGV > 6 then
    for i = 7, #ARGV do redis.call('hset', KEYS[8], ARGV[i], 0) end
    redis.call('zadd', KEYS[7], ARGV[5], ARGV[2])
  end
  redis.call('incr', KEYS[2] .. ':revision')
  redis.call('del', KEYS[3], KEYS[5])
  redis.call('set', KEYS[4], ARGV[4], 'EX', 86400)
  redis.call('ltrim', KEYS[2], ARGV[3], -1)
  local n = redis.call('llen', KEYS[2])
  if n == 0 then redis.call('zrem', KEYS[1], ARGV[2])
  else redis.call('zadd', KEYS[1], 'LT', ARGV[5], ARGV[2]) end
  return n`;

export function topicQueue(redis: Pick<Redis, "eval">, prefix: string, processor: (partition: string) => Processor,
  { batchSize = 5, delayMs = 45_000, record, onDecision, onError }: QueueOptions = {}) {
  const root = prefix + ":topics:";
  const due = root + "due";
  const checks = root + "checks";
  const active = new Map<string, Promise<void>>();
  const pending = new Set<string>();
  let polling: Promise<void> | undefined;
  // Long enough for the bounded model call, all fact and topic writes.
  const leaseMs = 300_000;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 12 || !(delayMs >= 0)) throw new Error("Invalid topic batch");

  async function process(partition: string, force: boolean) {
    const key = root + partition;
    const keys = [due, key, key + ":lock", key + ":history", key + ":plan", styleKeyForPartition(prefix, partition)];
    const owner = crypto.randomUUID();
    const api = processor(partition);
    const start = Date.now();
    while (true) {
      const data = await redis.eval(claim, keys.length, ...keys, owner, batchSize - 1, partition, leaseMs, Date.now() + leaseMs) as
        [string | null, string | null, string[], string | null] | [] | null;
      if (!data) {
        if (!force || Date.now() - start > 40_000) return;
        await Bun.sleep(100);
        continue;
      }
      if (!data.length) return;
      try {
        const history: History = data[0] ? JSON.parse(data[0]) : { previous: [], recent: [], deferred: [] };
        const incoming: Turn[] = data[2].map(row => JSON.parse(row));
        let batch: Batch;
        if (data[1]) batch = readBatch(data[1]);
        else {
          const turns = [...history.deferred, ...incoming];
          const decision = await api.plan(turns, history);
          const next = {
            previous: turns.filter(t => !decision.deferred.includes(t.id)).slice(-2),
            recent: [...new Set([...decision.groups.map(g => g.id).reverse(), ...history.recent])].slice(0, 6),
            // Give unresolved references one more batch, without rewriting facts already accepted.
            deferred: incoming.filter(t => decision.deferred.includes(t.id)),
          };
          batch = { count: incoming.length, decision, next };
          const ok = await redis.eval(`if redis.call('get', KEYS[1]) == ARGV[1] then
            redis.call('set', KEYS[2], ARGV[2]); return 1 end`, 2, keys[2], keys[4], owner, JSON.stringify(batch));
          if (!ok) throw new Error("Topic lease lost");
        }
        await api.save(batch.decision);
        await record?.(partition, incoming.slice(0, batch.count), batch.decision);
        // Publish the allowlisted projection only when this writer still owns the committed batch.
        const style = mergeReplyStyle(data[3], batch.decision.styleChanges);
        const touched = api.reconcile ? batch.decision.groups.map(g => g.id) : [];
        const left = await redis.eval(finish, keys.length + 2, ...keys, checks, key + ":dirty", owner, partition, batch.count,
          JSON.stringify(batch.next), Date.now(), style ?? "", ...touched) as number;
        if (left < 0) throw new Error("Topic lease lost");
        onDecision?.(partition, batch.decision);
        if (!left) {
          pending.delete(partition);
          return;
        }
      } catch (error) {
        await redis.eval(`if redis.call('get', KEYS[1]) == ARGV[1] then
          redis.call('del', KEYS[1]); redis.call('zadd', KEYS[2], ARGV[2], ARGV[3]) end`,
          2, keys[2], due, owner, Date.now() + 60_000, partition);
        throw error;
      }
    }
  }

  function run(partition: string, force = false) {
    const current = active.get(partition);
    if (current) return current;
    pending.delete(partition);
    const work = process(partition, force).catch(error => {
      onError?.(error);
      console.warn("memory_topic_batch_failed", { error: error instanceof Error ? error.name : "unknown" });
    }).finally(() => active.delete(partition));
    active.set(partition, work);
    return work;
  }

  // Claim a short check under the same partition lease as writes and Dreaming.
  // Never hold the lease waiting for model inference. A crash leaves the set due.
  async function reconcile(partition: string) {
    const key = root + partition;
    const owner = crypto.randomUUID();
    const keys = [checks, key + ":dirty", key + ":lock", key];
    const rows = await redis.eval(`
      local due = redis.call('zscore', KEYS[1], ARGV[1])
      if not due or tonumber(due) > tonumber(ARGV[2]) then return {} end
      if redis.call('exists', KEYS[2]) == 0 then redis.call('zrem', KEYS[1], ARGV[1]); return {} end
      redis.call('zadd', KEYS[1], ARGV[3], ARGV[1])
      if redis.call('exists', KEYS[4]) == 1 or not redis.call('set', KEYS[3], ARGV[4], 'NX', 'PX', 30000) then return {} end
      return redis.call('hgetall', KEYS[2])`, keys.length, ...keys, partition, Date.now(), Date.now() + 2000, owner) as string[];
    if (!rows.length) return;
    const attempts = new Map<string, number>();
    for (let i = 0; i < rows.length; i += 2) attempts.set(rows[i], Number(rows[i + 1]));
    let retry = 2000;
    let submitted: string[] | null = null;
    try {
      const check = processor(partition).reconcile;
      submitted = check ? await check(attempts) : [];
      if (submitted?.length === 0) retry = 0;
    } catch (error) {
      retry = 60_000;
      console.warn("memory_topic_sync_failed", { error: error instanceof Error ? error.name : "unknown" });
    } finally {
      await redis.eval(`
        if redis.call('get', KEYS[3]) ~= ARGV[1] then return end
        redis.call('del', KEYS[3])
        if ARGV[3] == '0' then
          redis.call('del', KEYS[2])
          redis.call('zrem', KEYS[1], ARGV[2])
        else
          for i = 4, #ARGV do redis.call('hincrby', KEYS[2], ARGV[i], 1) end
          redis.call('zadd', KEYS[1], ARGV[3], ARGV[2])
        end`, keys.length, ...keys, owner, partition, retry && Date.now() + retry, ...(submitted ?? []));
    }
  }

  async function tick(index: string, work: (partition: string) => Promise<void>) {
    const partitions = await redis.eval("return redis.call('zrangebyscore', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 8)",
      1, index, Date.now()) as string[];
    await Promise.all(partitions.map(partition => work(partition)));
  }

  const writes = new Map<string, Promise<void>>();
  let checking: Promise<void> | undefined;
  async function flush(partition: string) {
    await writes.get(partition);
    await active.get(partition);
    await run(partition, true);
  }
  return {
    enqueue(partition: string, turn: Turn) {
      const key = root + partition;
      const job = (writes.get(partition) ?? Promise.resolve()).then(async () => {
        const now = Date.now();
        const ready = await redis.eval(append, 3, due, key, key + ":seen:" + turn.id,
          partition, JSON.stringify(turn), batchSize, turn.explicit ? 1 : 0, now, now + delayMs);
        pending.add(partition);
        if (ready) void run(partition);
      }).catch(() => console.warn("memory_topic_enqueue_failed")).finally(() => {
        if (writes.get(partition) === job) writes.delete(partition);
      });
      writes.set(partition, job);
    },
    start() {
      const timer = setInterval(() => {
        polling ??= tick(due, run).catch(() => console.warn("memory_topic_poll_failed")).finally(() => { polling = undefined; });
        checking ??= tick(checks, reconcile).catch(() => console.warn("memory_topic_sync_failed")).finally(() => { checking = undefined; });
      }, 2000);
      return () => clearInterval(timer);
    },
    flush,
    async drain() {
      await Promise.all([polling, checking, ...writes.values()]);
      await Promise.all([...pending].map(flush));
      await Promise.all(active.values());
    },
  };
}
