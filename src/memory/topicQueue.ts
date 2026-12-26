import type Redis from "ioredis";
import { pageJobs, type Organizer } from "./pages/organizer";
import { mergeReplyStyle } from "./replyStyle";
import { memoryWriteLock, sessionQueueKey, styleKeyForPartition } from "./scope";
import type { Decision, History, Turn } from "./topics";
import type { MemoryStore } from "./store";

type Batch = { count: number; sourceIds?: string[]; decision: Decision; next: History };
// Older pending plans stored the same stable topic ID under "tag". Never re-plan a partial write.
function readBatch(raw: string): Batch {
  const batch: Batch = JSON.parse(raw);
  if (!Number.isInteger(batch.count) || batch.count < 1 || batch.count > 12 ||
      (batch.decision.facts !== undefined && batch.decision.groups.length)) throw new Error("Invalid memory batch");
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
  organizer?: Organizer;
  stale?: (bank: string, turns: Turn[]) => Promise<Set<string>>;
  onRetention?: (turns: Turn[], decision: Decision) => Promise<void>;
  record?: (partition: string, turns: Turn[], decision: Decision) => Promise<void>;
  onError?: (error: unknown) => void;
  batchSize?: number; delayMs?: number; onDecision?: (partition: string, decision: Decision) => void;
};

const append = `
  if redis.call('exists', KEYS[5]) == 1 then return -1 end
  if not redis.call('set', KEYS[3], 1, 'NX', 'EX', 604800) then return -1 end
  local n = redis.call('rpush', KEYS[2], ARGV[2])
  redis.call('zadd', KEYS[4], 'NX', ARGV[5], ARGV[1])
  local ready = n >= tonumber(ARGV[3]) or ARGV[4] == '1'
  redis.call('zadd', KEYS[1], 'LT', ready and ARGV[5] or ARGV[6], ARGV[1])
  return ready and 1 or 0`;

const claim = `
  if redis.call('llen', KEYS[2]) == 0 then
    redis.call('zrem', KEYS[1], ARGV[3])
    redis.call('zrem', KEYS[7], ARGV[3])
    return {}
  end
  if not redis.call('set', KEYS[3], ARGV[1], 'NX', 'PX', ARGV[4]) then return nil end
  redis.call('zadd', KEYS[1], ARGV[5], ARGV[3])
  local plan = redis.call('get', KEYS[5])
  local history = redis.call('get', KEYS[4]) or redis.call('get', KEYS[8])
  return {history, plan, redis.call('lrange', KEYS[2], 0, plan and 11 or ARGV[2]), redis.call('get', KEYS[6])}`;

// Keep the validated plan until all storage operations have succeeded.
// A remote write can have succeeded even if its HTTP response was lost.
const finish = `
  if redis.call('get', KEYS[3]) ~= ARGV[1] then return -1 end
  if ARGV[6] ~= '' then redis.call('set', KEYS[6], ARGV[6]) end
  if ARGV[9] ~= '' then
    for _, job in ipairs(cjson.decode(ARGV[9])) do redis.call('rpush', KEYS[12], job) end
    redis.call('zadd', KEYS[13], 'NX', ARGV[5], ARGV[7])
  end
  if #ARGV > 9 then
    for i = 10, #ARGV do redis.call('hset', KEYS[10], ARGV[i], 0) end
    redis.call('zadd', KEYS[9], ARGV[5], ARGV[7])
  end
  if ARGV[8] == '1' then redis.call('incr', KEYS[11]) end
  redis.call('del', KEYS[3], KEYS[5])
  redis.call('set', KEYS[4], ARGV[4], 'EX', 86400)
  redis.call('ltrim', KEYS[2], ARGV[3], -1)
  local n = redis.call('llen', KEYS[2])
  if n == 0 then
    redis.call('zrem', KEYS[1], ARGV[2])
    redis.call('zrem', KEYS[7], ARGV[2])
  else redis.call('zadd', KEYS[1], 'LT', ARGV[5], ARGV[2]) end
  return n`;

export function topicQueue(redis: Pick<Redis, "eval">, prefix: string, processor: (partition: string) => Processor,
  { batchSize = 5, delayMs = 45_000, stale, organizer, record, onRetention, onDecision, onError }: QueueOptions = {}) {
  const root = prefix + ":topics:";
  // A pre-upgrade poller must never interpret a session queue as a bank ID.
  const legacyDue = root + "due";
  const due = root + "sessions:due";
  const bankOf = (queue: string) => queue.split(":session:", 1)[0];
  const checks = root + "checks";
  const active = new Map<string, Promise<void>>();
  const pending = new Set<string>();
  let polling: Promise<void> | undefined;
  // Long enough for the bounded model call, all fact and topic writes.
  const leaseMs = 300_000;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 12 || !(delayMs >= 0)) throw new Error("Invalid topic batch");

  async function process(queue: string, force: boolean) {
    const partition = bankOf(queue);
    const key = root + queue;
    const bank = root + partition;
    const index = queue === partition ? legacyDue : due;
    // Single bank lease protects retain, style read/merge, refresh and revision.
    // The list, saved plan and conversation history are always queue-local.
    const keys = [index, key, memoryWriteLock(prefix, partition), key + ":history", key + ":plan",
      styleKeyForPartition(prefix, partition), bank + ":sessions", bank + ":history"];
    const owner = crypto.randomUUID();
    const api = processor(partition);
    const start = Date.now();
    while (true) {
      const data = await redis.eval(claim, keys.length, ...keys, owner, batchSize - 1, queue, leaseMs, Date.now() + leaseMs) as
        [string | null, string | null, string[], string | null] | [] | null;
      if (!data) {
        if (!force || Date.now() - start > 40_000) return;
        await Bun.sleep(100);
        continue;
      }
      if (!data.length) { pending.delete(queue); return; }
      try {
        const history: History = data[0] ? JSON.parse(data[0]) : { previous: [], recent: [], deferred: [] };
        const incoming: Turn[] = data[2].map(row => JSON.parse(row));
        const session = incoming[0].sessionId;
        if (queue !== partition && incoming.some(t => sessionQueueKey(partition, t.sessionId) !== queue)) {
          throw new Error("Mismatched session queue");
        }
        if (stale) {
          const old = await stale(partition, [...incoming, ...history.previous, ...history.deferred]);
          history.previous = history.previous.filter(t => !old.has(t.id));
          history.deferred = history.deferred.filter(t => !old.has(t.id));
          if (old.size) history.suppressReply = true;
          // Old plans were drained before the fence. Discard only stale queue
          // heads; don't renumber any already committed document.
          if (old.has(incoming[0].id)) {
            const count = data[1] ? readBatch(data[1]).count : 1;
            if (!incoming.slice(0, count).every(t => old.has(t.id))) throw new Error("Mixed stale plan");
            await redis.eval(`if redis.call('get', KEYS[1]) == ARGV[1] then
              redis.call('ltrim', KEYS[2], ARGV[2], -1); redis.call('del',KEYS[3],KEYS[1])
              redis.call('zadd', KEYS[4], 0, ARGV[3]) end`, 4, keys[2], key, keys[4], index, owner, count, queue);
            continue;
          }
          const boundary = incoming.findIndex(t => old.has(t.id));
          if (boundary > 0) incoming.length = boundary;
        }
        let batch: Batch;
        if (data[1]) {
          batch = readBatch(data[1]);
          if (batch.count > incoming.length) throw new Error("Missing queued sources");
          if (queue !== partition && (batch.sourceIds?.length !== batch.count ||
              batch.sourceIds.some((id, i) => id !== incoming[i].id) ||
              batch.decision.facts?.some(f => f.source.sessionId !== session))) {
            throw new Error("Mismatched memory plan");
          }
        } else {
          // An old Main list can straddle a rotation. Never re-extract a saved
          // plan, but split fresh work on that boundary and fence legacy history.
          const boundary = incoming.findIndex(t => t.sessionId !== session);
          if (boundary >= 0) incoming.length = boundary;
          history.previous = history.previous.filter(t => t.sessionId === session);
          history.deferred = history.deferred.filter(t => t.sessionId === session);
          // Freeze context before deferring. A newer assistant answer must not
          // become the previous reply of a reconsidered turn on the next pass.
          const last = history.previous.at(-1);
          for (const [i, t] of incoming.entries()) {
            if (!i && history.suppressReply) t.priorReply = "";
            else t.priorReply ??= (incoming[i - 1] ?? last)?.assistant;
          }
          history.previous = history.previous.filter(t => !history.deferred.some(d => d.id === t.id));
          const turns = [...history.deferred, ...incoming];
          const decision = await api.plan(turns, history);
          const limited = new Set(decision.restricted);
          // Keep restricted input and its reply out of future extraction, including deferred plans.
          for (let i = 1; i < turns.length; i++) if (limited.has(turns[i - 1].id)) turns[i].priorReply = "";
          const next = {
            ...(limited.has(turns.at(-1)!.id) && { suppressReply: true }),
            previous: [...history.previous, ...turns].slice(-2).filter(t => !limited.has(t.id)),
            recent: [...new Set([...decision.groups.map(g => g.id).reverse(), ...history.recent])].slice(0, 6),
            // Give unresolved references one more batch, without rewriting facts already accepted.
            deferred: incoming.filter(t => decision.deferred.includes(t.id)),
          };
          batch = { count: incoming.length, sourceIds: incoming.map(t => t.id), decision, next };
          const ok = await redis.eval(`if redis.call('get', KEYS[1]) == ARGV[1] then
            redis.call('set', KEYS[2], ARGV[2]); return 1 end`, 2, keys[2], keys[4], owner, JSON.stringify(batch));
          if (!ok) throw new Error("Topic lease lost");
        }
        if (stale && (await stale(partition, incoming.slice(0, batch.count))).size) throw new Error("Expired memory plan");
        await onRetention?.(incoming.slice(0, batch.count), batch.decision);
        await api.save(batch.decision);
        const eligible = incoming.slice(0, batch.count).filter(t => !batch.decision.restricted?.includes(t.id));
        if (eligible.length) await record?.(partition, eligible, batch.decision);
        // Publish the allowlisted projection only when this writer still owns the committed batch.
        const main = incoming.slice(0, batch.count).every(t => t.scopeType === "main");
        const style = main ? mergeReplyStyle(data[3], batch.decision.styleChanges) : undefined;
        const touched = api.reconcile ? batch.decision.groups.map(g => g.id) : [];
        const changed = style !== undefined || !!batch.decision.facts?.length || batch.decision.groups.some(g => g.facts.length);
        const jobs = organizer && queue !== partition
          ? pageJobs(incoming.slice(0, batch.count), batch.decision) : [];
        if (jobs.length && changed && organizer?.suggestions) {
          const revision = String(Number(await redis.eval("return redis.call('get',KEYS[1])", 1, bank + ":revision") ?? "0") + 1);
          for (const job of jobs) if (!job.goal && !job.deferred) job.discoverAt = revision;
        }
        const left = await redis.eval(finish, keys.length + 5, ...keys, checks, bank + ":dirty", bank + ":revision",
          bank + ":pages", root + "pages:due",
          owner, queue, batch.count, JSON.stringify(batch.next), Date.now(), style ?? "", partition, changed ? 1 : 0,
          jobs.length ? JSON.stringify(jobs.map(j => JSON.stringify(j))) : "", ...touched) as number;
        if (left < 0) throw new Error("Topic lease lost");
        onDecision?.(partition, batch.decision);
        if (!left) {
          pending.delete(queue);
          return;
        }
      } catch (error) {
        await redis.eval(`if redis.call('get', KEYS[1]) == ARGV[1] then
          redis.call('del', KEYS[1]); redis.call('zadd', KEYS[2], ARGV[2], ARGV[3]) end`,
          2, keys[2], index, owner, Date.now() + 60_000, queue);
        throw error;
      }
    }
  }

  function reportError(error: unknown) {
    onError?.(error);
    console.warn("memory_topic_batch_failed", { error: error instanceof Error ? error.name : "unknown" });
  }

  function run(queue: string, force = false) {
    const current = active.get(queue);
    if (current) return current;
    const work = process(queue, force).catch(reportError).finally(() => active.delete(queue));
    active.set(queue, work);
    return work;
  }

  // Claim a short check under the same partition lease as writes and Dreaming.
  // Never hold the lease waiting for model inference. A crash leaves the set due.
  async function reconcile(partition: string) {
    const key = root + partition;
    const owner = crypto.randomUUID();
    const keys = [checks, key + ":dirty", memoryWriteLock(prefix, partition), key, key + ":sessions"];
    const rows = await redis.eval(`
      local due = redis.call('zscore', KEYS[1], ARGV[1])
      if not due or tonumber(due) > tonumber(ARGV[2]) then return {} end
      if redis.call('exists', KEYS[2]) == 0 then redis.call('zrem', KEYS[1], ARGV[1]); return {} end
      redis.call('zadd', KEYS[1], ARGV[3], ARGV[1])
      if redis.call('exists', KEYS[4], KEYS[5]) > 0 or not redis.call('set', KEYS[3], ARGV[4], 'NX', 'PX', 30000) then return {} end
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
  let organizing: Promise<void> | undefined;
  let checking: Promise<void> | undefined;
  async function flush(partition: string) {
    await writes.get(partition);
    // Flush one account, including work accepted by another gateway. Never
    // merge its queues or drop the rest when one room has a pending retry.
    const bank = root + partition;
    const queues = await redis.eval(`
      local queues = redis.call('zrange', KEYS[2], 0, -1)
      if redis.call('llen', KEYS[1]) > 0 then table.insert(queues, 1, ARGV[1]) end
      return queues`, 2, bank, bank + ":sessions", partition).catch(error => {
      reportError(error);
      return [];
    }) as string[];
    for (const queue of queues) {
      if (bankOf(queue) !== partition) throw new Error("Mismatched memory bank");
      await active.get(queue);
      await run(queue, true);
    }
  }
  return {
    enqueue(partition: string, turn: Turn, legacyPartition = partition) {
      const queue = sessionQueueKey(partition, turn.sessionId);
      const key = root + queue;
      const job = (writes.get(partition) ?? Promise.resolve()).then(async () => {
        const now = Date.now();
        const ready = await redis.eval(append, 5, due, key, key + ":seen:" + turn.id,
          root + partition + ":sessions", root + legacyPartition + ":seen:" + turn.id,
          queue, JSON.stringify(turn), batchSize, turn.explicit ? 1 : 0, now, now + delayMs);
        if (ready === -1) return;
        pending.add(queue);
        if (ready) void run(queue);
      }).catch(() => console.warn("memory_topic_enqueue_failed")).finally(() => {
        if (writes.get(partition) === job) writes.delete(partition);
      });
      writes.set(partition, job);
    },
    start(recover?: () => Promise<void>) {
      const timer = setInterval(() => {
        polling ??= Promise.all([tick(legacyDue, run), tick(due, run), recover?.()]).then(() => {})
          .catch(() => console.warn("memory_topic_poll_failed")).finally(() => { polling = undefined; });
        if (organizer) organizing ??= Promise.all([
          organizer.recover(), tick(root + "pages:due", organizer.step),
        ]).then(() => {}).catch(reportError).finally(() => { organizing = undefined; });
        checking ??= tick(checks, reconcile).catch(() => console.warn("memory_topic_sync_failed")).finally(() => { checking = undefined; });
      }, 2000);
      return () => clearInterval(timer);
    },
    flush,
    async drain() {
      await Promise.all([polling, checking, organizing, ...writes.values()]);
      await Promise.all([...new Set([...pending].map(bankOf))].map(flush));
      await Promise.all(active.values());
    },
  };
}
