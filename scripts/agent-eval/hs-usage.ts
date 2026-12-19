import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type HsUsage = {
  bank: string; id: string; model: string; kind: "llm" | "embedding" | "rerank" | "missing";
  input?: number; output?: number; cached?: number; missing?: string;
};

const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const tokens = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;

// Trace responses include prompts, completions, provider errors and metadata. Keep only billing fields.
function usage(bank: string, trace: Record<string, unknown>): HsUsage {
  if (typeof trace.id !== "string" || !trace.id || typeof trace.scope !== "string") throw Error();
  const id = hash(bank + "/" + trace.id);
  const model = typeof trace.model === "string" && /^(?!sk-)[\w.:/-]{1,160}$/.test(trace.model)
    ? trace.model : "unknown";
  const kind = trace.scope.startsWith("embedding") ? "embedding" : trace.scope === "rerank" ? "rerank" : "llm";
  const input = tokens(trace.input_tokens);
  const output = tokens(trace.output_tokens) ?? (kind === "llm" ? undefined : 0);
  const hit = tokens(trace.cached_tokens) ?? (kind === "llm" ? undefined : 0);
  const cached = input != null && hit != null && hit <= input ? hit : undefined;
  const missing = model === "unknown" || input == null || output == null ? "usage" : undefined;
  return { bank, id, kind, model, input, output, cached, missing };
}

// Each isolated bank has one owner. Synchronous append keeps different cleanup tasks from
// interleaving a read with a write, and O_APPEND allows sibling processes to share the file.
function append(path: string, rows: HsUsage[]) {
  const seen = new Set<string>();
  if (existsSync(path)) {
    for (const line of readFileSync(path, "utf8").split("\n")) if (line) seen.add(JSON.parse(line).id);
  }
  const fresh = rows.filter(row => !seen.has(row.id));
  if (fresh.length) appendFileSync(path, fresh.map(row => JSON.stringify(row) + "\n").join(""), { mode: 0o600 });
}

/** Best effort, before deleting a synthetic bank. Never log response contents or block cleanup on errors. */
export async function saveBankUsage(bankURL: string, headers: Record<string, string>): Promise<void> {
  const dir = process.env.AGENT_EVAL_OUTPUT;
  if (!dir) return;
  const bank = hash(bankURL);
  const rows = new Map<string, HsUsage>();
  let missing = "unavailable";
  try {
    const url = new URL(bankURL);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/\/v1\/default\/banks\/[^/]+$/.test(url.pathname)
        || url.search || url.hash || url.username || url.password) throw Error();
    // Hindsight persists per-request audit rows asynchronously, newest first.
    await Bun.sleep(1500);
    const signal = AbortSignal.timeout(30_000);
    for (let offset = 0; ; ) {
      const response = await fetch(bankURL + "/llm-requests?limit=100&offset=" + offset, {
        headers, redirect: "error", signal,
      });
      if (!response.ok) {
        missing = "HTTP " + response.status;
        throw Error();
      }
      const { items, total } = await response.json();
      if (!Array.isArray(items) || tokens(total) == null) throw Error();
      for (const item of items) {
        const row = usage(bank, item);
        rows.set(row.id, row);
      }
      offset += items.length;
      if (!items.length || offset >= total) {
        if (rows.size !== total || !total) {
          missing = total ? "incomplete" : "empty";
          throw Error();
        }
        break;
      }
    }
  } catch {
    console.warn("Hindsight 用量采集不完整", bank.slice(0, 12), missing);
    const id = hash(bank + "/missing/" + missing);
    rows.set(id, { bank, id, kind: "missing", model: "unknown", missing });
  }
  try {
    append(join(dir, "hs-usage.jsonl"), [...rows.values()]);
  } catch {
    console.warn("Hindsight 用量写入失败", bank.slice(0, 12));
  }
}
