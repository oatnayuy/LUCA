import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveBankUsage } from "../../scripts/agent-eval/hs-usage";
import type { HsUsage } from "../../scripts/agent-eval/hs-usage";

test("bank accounting is opt-in, deduplicates paged traces and only persists billing metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "luca-meter-"));
  const previous = process.env.AGENT_EVAL_OUTPUT;
  const base = "http://localhost:18888/v1/default/banks/private-";
  const headers = { Authorization: "Bearer private-secret" };
  const llm = { id: "private-id", scope: "retain", model: "gpt-5.4-mini", input_tokens: 50, output_tokens: 8,
    cached_tokens: 12, input: "private-input", output: "private-output", error: "private-error" };
  const embed = { id: "private-vector", scope: "embedding_retain", model: "Qwen/Qwen3-Embedding-0.6B", input_tokens: 20 };
  const wait = spyOn(Bun, "sleep").mockResolvedValue(undefined);
  const http: { fetch(url: string, options: RequestInit): Promise<Response> } = globalThis;
  const request = spyOn(http, "fetch").mockImplementation(async (url, options) => {
    expect(options?.headers).toEqual(headers);
    expect(options?.redirect).toBe("error");
    const path = String(url);
    if (path.includes("private-failure")) return new Response("private-details", { status: 503 });
    if (path.includes("private-incomplete")) return Response.json({ total: 2, items: [llm, llm] });
    if (path.endsWith("offset=0")) return Response.json({ total: 3, items: [llm, embed] });
    return Response.json({ total: 3, items: [{ id: "private-rank", scope: "rerank", model: "rank", input_tokens: null }] });
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    delete process.env.AGENT_EVAL_OUTPUT;
    await saveBankUsage(base + "one", headers);
    expect(request).not.toHaveBeenCalled();
    process.env.AGENT_EVAL_OUTPUT = dir;
    await Promise.all(["one", "one", "two", "failure", "incomplete"].map(id => saveBankUsage(base + id, headers)));
    expect(request).toHaveBeenCalledWith(base + "one/llm-requests?limit=100&offset=2", expect.anything());
    const text = await Bun.file(join(dir, "hs-usage.jsonl")).text();
    expect(text + JSON.stringify(warn.mock.calls)).not.toContain("private-");
    const rows: HsUsage[] = text.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.length).toBe(9);
    expect(new Set(rows.map(r => r.id)).size).toBe(rows.length);
    expect(new Set(rows.map(r => r.bank)).size).toBe(4);
    expect(rows.find(r => r.kind === "llm")).toMatchObject({ model: llm.model, input: 50, output: 8, cached: 12 });
    expect(rows.find(r => r.kind === "embedding")).toMatchObject({ model: embed.model, input: 20, output: 0, cached: 0 });
    expect(rows.find(r => r.kind === "rerank")?.missing).toBe("usage");
    expect(rows.filter(r => r.kind === "missing").map(r => r.missing).sort()).toEqual(["HTTP 503", "incomplete"]);
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    if (previous == null) delete process.env.AGENT_EVAL_OUTPUT;
    else process.env.AGENT_EVAL_OUTPUT = previous;
    warn.mockRestore();
    wait.mockRestore();
    request.mockRestore();
    await rm(dir, { recursive: true });
  }
});
