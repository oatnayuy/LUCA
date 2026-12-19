import { strict as assert } from "node:assert";
import { readWorkerEnv } from "../../src/config/env";
import { hindsightBank } from "../../src/memory/hindsight";
import type { MemorySession } from "../../src/memory/interface";
import { saveBankUsage } from "../agent-eval/hs-usage";
import { history } from "./history";

export type Unit = { id: string; text: string; fact_type: string; document_id: string | null;
  source_memory_ids?: string[] | null; mentioned_at?: string | null };
export type Folder = { observation_count: number; folders: Folder[]; files: {
  kind: string; path: string; title: string; observations: { id: string; text: string }[];
}[] };
type Stats = { total_documents: number; total_observations: number; pending_consolidation: number;
  failed_consolidation: number; pending_operations: number; failed_operations: number;
  operations_by_status: Record<string, number> };

export function trial(id: string, turns = history()) {
  assert(/^history-[a-f0-9-]{36}$/.test(id));
  const env = { ...readWorkerEnv(), REDIS_PREFIX: id };
  const base = env.HINDSIGHT_BASE_URL.replace(/\/$/, "");
  for (const address of [base, env.REDIS_URL, env.DATABASE_URL]) {
    assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(address).hostname), "Requires local test services");
  }
  const main: MemorySession = { userId: id, scopeType: "main", id: crypto.randomUUID() };
  const headers = { "content-type": "application/json",
    ...(env.HINDSIGHT_API_KEY && { authorization: "Bearer " + env.HINDSIGHT_API_KEY }) };
  async function request<T>(scope: MemorySession, path: string, body?: object): Promise<T> {
    const url = base + "/v1/default/banks/" + hindsightBank(id, scope) + path;
    const res = await fetch(url, { headers, method: body ? "POST" : "GET", redirect: "error",
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(body ? 150_000 : 15_000) });
    if (!res.ok) throw new Error("Hindsight " + path + " HTTP " + res.status);
    return res.json();
  }
  const stats = () => request<Stats>(main, "/stats?refresh=true");
  const tree = () => request<Folder>(main, "/observations/tree");
  async function load(start = 0) {
    const t = performance.now();
    for (let offset = start; offset < turns.length;) {
      const batch = turns.slice(offset, offset + (offset === 0 ? 10 : 20));
      const items = batch.map(({ n, timestamp, user, assistant }) => ({
        content: JSON.stringify({ user, assistant }), timestamp, document_id: "turn-" + n,
        context: "Conversation. Distinguish the user's statements from assistant suggestions.",
      }));
      const res = await request<{ success: boolean; items_count: number }>(main, "/memories", { async: false, items });
      assert(res.success && res.items_count === items.length, "Incomplete retain batch");
      offset += items.length;
      const current = await stats();
      console.log("写入", offset + "/" + turns.length, "待整理", current.pending_consolidation,
        "已生成结论", current.total_observations, Math.round((performance.now() - t) / 1000) + "秒");
      if (offset === 10) {
        const first = await request<{ items: Unit[] }>(main, "/memories/list?limit=100");
        assert(first.items.some(row => row.document_id?.startsWith("turn-") && row.mentioned_at?.startsWith(turns[0].timestamp.slice(0, 7))),
          "Check document provenance and event timestamps before continuing");
      }
    }
    return Math.round(performance.now() - t);
  }
  async function settled() {
    const start = Date.now();
    let stable = 0;
    for (;;) {
      const state = await stats();
      if (state.pending_consolidation === 0 && !state.pending_operations && !state.operations_by_status.processing) stable++;
      else stable = 0;
      if (stable === 2 || Date.now() - start > 900_000) return { state, stable: stable === 2 };
      console.log("等待后台整理，剩余", state.pending_consolidation, "条，已生成", state.total_observations, "条结论");
      await Bun.sleep(stable ? 1500 : 10_000);
    }
  }
  async function units() {
    const rows: Unit[] = [];
    for (;;) {
      const page = await request<{ items: Unit[]; total: number }>(main, "/memories/list?limit=100&offset=" + rows.length);
      rows.push(...page.items);
      if (rows.length >= page.total) break;
      assert(page.items.length, "Incomplete memory listing");
    }
    return rows;
  }
  async function remove(scope: MemorySession) {
    assert(scope.userId.startsWith(id));
    const bankURL = base + "/v1/default/banks/" + hindsightBank(id, scope);
    await saveBankUsage(bankURL, headers);
    const res = await fetch(bankURL, {
      method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok && res.status !== 404) throw new Error("Bank cleanup HTTP " + res.status);
  }
  async function retrieve(query: string, options: object) {
    return request<{ results: { text: string; type?: string; mentioned_at?: string }[] }>(
      main, "/memories/recall", { query, ...options });
  }
  async function recall(query: string, options: object) {
    const response = await retrieve(query, options);
    return response.results.map(row =>
      [row.mentioned_at, row.type, row.text.replace(/\s+/g, " ")].filter(Boolean).join(" "));
  }
  async function add(text: string) {
    const res = await request<{ success: boolean }>(main, "/memories", { async: false, items: [{
      content: JSON.stringify({ user: text, assistant: "收到。" }), timestamp: new Date().toISOString(),
      context: "Conversation. Distinguish the user's statements from assistant suggestions.", document_id: crypto.randomUUID(),
    }] });
    assert(res.success);
  }
  return { id, env, main, turns, request, load, settled, stats, tree, units, remove, recall, retrieve, add };
}
export type Trial = ReturnType<typeof trial>;
