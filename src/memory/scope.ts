import type { MemorySession } from "./interface";

// Server-assigned identities only. Include the deployment prefix even when Redis is shared.
const hash = (parts: string[]) => new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex");

// Reuse Main's existing bank. Never copy or fall back to a former private Side bank.
export function memoryKey(prefix: string, scope: MemorySession) {
  return "luca-" + hash([prefix, scope.userId, "main"]).slice(0, 48);
}

// Old maintenance jobs must resolve their original partition, including on manual retry.
export function legacyMemoryKey(prefix: string, scope: MemorySession) {
  const parts = [prefix, scope.userId, scope.scopeType];
  if (scope.scopeType === "side") parts.push(scope.id);
  return "luca-" + hash(parts).slice(0, 48);
}

// Keep queued inputs and their extraction state separate, even across Main rotations.
export const sessionQueueKey = (partition: string, sessionId: string) =>
  partition + ":session:" + hash([sessionId]).slice(0, 48);

// All bank mutations (including explicit native pages) share this Redis lease.
export const memoryWriteLock = (prefix: string, partition: string) => prefix + ":topics:" + partition + ":lock";

export const styleKeyForPartition = (prefix: string, partition: string) => prefix + ":topics:" + partition + ":reply-style";

export function replyStyleKey(prefix: string, userId: string) {
  return styleKeyForPartition(prefix, memoryKey(prefix, { id: "", userId, scopeType: "main" }));
}
