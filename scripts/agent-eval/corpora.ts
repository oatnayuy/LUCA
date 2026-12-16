import assert from "node:assert/strict";
import { extraHistory, holdoutHistory } from "../memory-eval/holdout";
import { trial } from "../memory-eval/service";
import type { Trial } from "../memory-eval/service";

// Export only the local, synthetic bank created for this trial.
export async function freezeCorpus(bank: Trial, path: string) {
  const { operation_id } = await bank.request<{ operation_id: string }>(bank.main, "/transfer/export", {});
  assert(operation_id);
  for (let attempt = 0; attempt < 120; attempt++) {
    await Bun.sleep(1000);
    const state = await bank.request<{ status: string; result_metadata?: { download_url: string } }>(
      bank.main, "/operations/" + encodeURIComponent(operation_id));
    if (state.status === "failed" || state.status === "cancelled") throw Error("Hindsight export failed");
    if (state.status !== "completed") continue;
    const base = new URL(bank.env.HINDSIGHT_BASE_URL);
    const url = new URL(state.result_metadata!.download_url, base);
    assert(url.pathname.startsWith("/v1/default/files/download/"));
    const res = await fetch(base.origin + url.pathname + url.search, {
      redirect: "error", signal: AbortSignal.timeout(90_000),
      headers: bank.env.HINDSIGHT_API_KEY ? { Authorization: "Bearer " + bank.env.HINDSIGHT_API_KEY } : {},
    });
    assert(res.ok, "Cannot download Hindsight archive");
    const bytes = await res.bytes();
    assert(bytes[0] === 80 && bytes[1] === 75, "Invalid bank archive");
    await Bun.write(path, bytes);
    return { bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
  }
  throw Error("Hindsight export timeout");
}

// Match the original recording protocol. No prompts, labels or answer keys are retained.
export async function withCorpora<T>(run: (banks: Trial[]) => Promise<T>) {
  const banks = [trial("history-" + crypto.randomUUID()),
    trial("history-" + crypto.randomUUID(), [...holdoutHistory(), ...extraHistory()])];
  try {
    for (const bank of banks) {
      await bank.load();
      const { stable, state } = await bank.settled();
      assert(stable && !state.failed_consolidation && !state.failed_operations, "Incomplete Hindsight ingestion");
      assert.equal(state.total_documents, bank.turns.length);
      console.info("测试库就绪", bank.id, state.total_documents, "轮", state.total_observations, "条结论");
    }
    return await run(banks);
  } finally {
    await Promise.all(banks.map(bank => bank.remove(bank.main)));
  }
}
