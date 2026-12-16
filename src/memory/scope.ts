import type { MemorySession } from "./interface";

// Keep existing storage partitions and queued work across upgrades.
const hash = (parts: string[]) => new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex");

// Never accept a partition key from the model or the client. A Main survives session rotation.
export function memoryKey(prefix: string, scope: MemorySession) {
  const parts = [prefix, scope.userId, scope.scopeType];
  if (scope.scopeType === "side") parts.push(scope.id);
  return "luca-" + hash(parts).slice(0, 48);
}

export const styleKeyForPartition = (prefix: string, partition: string) => prefix + ":topics:" + partition + ":reply-style";

export function replyStyleKey(prefix: string, userId: string) {
  return styleKeyForPartition(prefix, memoryKey(prefix, { id: "", userId, scopeType: "main" }));
}
