import { compactEvidence, sameEvidence } from "./pageEvidence";
import { z } from "zod";
import type { Fact, Maintenance, Source } from "../dreaming/types";
import type { Topic } from "../topics";
import { topicTag } from "./evidence";
import { publicMemory } from "../evidence";

type Request = (method: string, path: string, data?: object, timeout?: number) => Promise<any>;
const rows = z.object({
  total: z.number(), items: z.array(z.object({
    id: z.string(), text: z.string(), document_id: z.string().nullish(), tags: z.array(z.string()).nullish(),
    mentioned_at: z.string().nullish(), metadata: z.object({ message_id: z.string().optional() }).nullish(),
  })),
});
const tree = z.object({ roots: z.array(z.object({
  id: z.string(), tags: z.array(z.string()), mental_model_id: z.string().nullish(), is_stale: z.boolean().nullish(),
  trigger: z.record(z.string(), z.unknown()).nullish(), description: z.string().nullish(),
})) });

export function maintenance(request: Request, directory: () => Promise<(Topic & { pageId: string; stale?: boolean | null })[]>,
  savePage: (topic: Topic) => Promise<void>, timeout: number, compactChars = 0,
  encode?: (source: Omit<Source, "text">, text: string) => Promise<{ content: string; timestamp: string }>,
  checkOperations = false, upgradeQuery?: (description: string) => string | undefined): Maintenance {
  const nodes = async () => tree.parse(await request("GET", "/pages/tree")).roots;
  async function waitFor(check: () => Promise<boolean>) {
    const until = Date.now() + timeout;
    do {
      if (await check()) return;
      await Bun.sleep(500);
    } while (Date.now() < until);
    throw new Error("Hindsight maintenance timeout");
  }
  async function settle() {
    if (checkOperations) {
      // Bank statistics can lag behind page refreshes. Allow chained work to
      // appear before treating an empty queue as the end of consolidation.
      let quiet = 0;
      await waitFor(async () => {
        const pending = await Promise.all(["pending", "processing"].map(async status => {
          const page = await request("GET", "/operations?status=" + status + "&limit=1");
          return (page.operations ?? page.items).length;
        }));
        quiet = pending.some(Boolean) ? 0 : quiet + 1;
        return quiet >= 3;
      });
    }
    return waitFor(async () => {
      const stats = await request("GET", "/stats");
      if (stats.failed_consolidation) throw new Error("Hindsight has unconsolidated failures");
      return checkOperations || (!stats.pending_operations && !stats.operations_by_status?.processing && !stats.pending_consolidation);
    });
  }
  return {
    settle,
    async searchFacts(query, timeout) {
      const data = await request("POST", "/memories/recall", {
        query, types: ["world"], budget: "low", max_tokens: 600,
      }, timeout);
      // Resolve IDs against the inspected bank, never import text or tags from search.
      const hit = z.object({ id: z.string(), type: z.string().nullish(),
        scores: z.object({ semantic: z.number().nullish() }).nullish() });
      return z.array(hit).parse(data.results).flatMap(r =>
        r.type === "world" && r.scores?.semantic != null ? [{ id: r.id, similarity: r.scores.semantic }] : []);
    },
    async inspect() {
      const pages = await directory();
      const topics = pages.map(({ id, title, scope }) => ({ id, title, scope }));
      const staleTopics = pages.filter(p => p.stale).map(p => p.id);
      const facts: Fact[] = [];
      const excluded: string[] = [], retiredSources: string[] = [];
      for (let offset = 0; ; ) {
        const page = rows.parse(await request("GET", "/memories/list?type=world&state=valid&limit=100&offset=" + offset));
        for (const item of page.items) {
          const topic = item.tags?.[0];
          if (topic && /^(past|weak|duplicate|hypothesis):/.test(topic)) {
            excluded.push(publicMemory(item.text));
            if (!topic.startsWith("hypothesis:") && item.metadata?.message_id) retiredSources.push(item.metadata.message_id);
          }
          if (!topic || !topicTag.test(topic) || item.tags?.length !== 1 || !item.document_id) continue;
          facts.push({ id: item.id, document: item.document_id, topic, text: publicMemory(item.text),
            time: item.mentioned_at ?? "", source: item.metadata?.message_id ?? "" });
        }
        offset += page.items.length;
        if (offset >= page.total || !page.items.length) break;
      }
      return { topics, facts, excluded, retiredSources, staleTopics };
    },
    async body(id) {
      const node = (await nodes()).find(n => n.tags.length === 1 && n.tags[0] === id);
      if (!node) return "";
      return publicMemory((await request("GET", "/pages/" + encodeURIComponent(node.id))).body ?? "");
    },
    async apply(c) {
      if (c.kind === "page") return savePage(c.to);
      if (c.kind === "archive") {
        const from = c.archived ? c.topic : "archive:" + c.topic;
        const node = (await nodes()).find(n => n.tags.length === 1 && n.tags[0] === from);
        if (node) await request("PATCH", "/pages/nodes/" + encodeURIComponent(node.id),
          { tags: [c.archived ? "archive:" + c.topic : c.topic] });
        return;
      }
      if (c.kind === "move") {
        const result = await request("PATCH", "/documents/" + encodeURIComponent(c.document),
          { tags: [c.to], observation_scopes: "combined" }, 30_000);
        if (!result.success) throw new Error("Hindsight reclassification failed");
        return;
      }
      const data = encode ? await encode(c.source, c.text) : { content: c.text, timestamp: c.source.timestamp };
      const result = await request("POST", "/memories", { async: false, items: [{
        ...data, document_id: c.document, tags: [c.topic],
        observation_scopes: "combined", resolve_entities: false, entities: [],
        metadata: { session_id: c.source.sessionId, message_id: c.source.id },
      }] }, 90_000);
      if (!result.success) throw new Error("Hindsight repair failed");
    },
    async refresh(ids, policy, guard) {
      if (!ids.length) return 0;
      let reused = 0;
      await settle();
      const pages = await nodes();
      for (const id of new Set(ids)) {
        const page = pages.find(n => n.tags.length === 1 && n.tags[0] === id);
        if (!page?.mental_model_id) throw new Error("Missing Hindsight page for refresh");
        await guard();
        if (!page.is_stale && policy.reuseVerifiedPages && !policy.refreshAll && compactChars) {
          const evidence = await compactEvidence(id, compactChars, path => request("GET", path));
          if (evidence && sameEvidence((await request("GET", "/pages/" + encodeURIComponent(page.id))).body ?? "", evidence)) {
            reused++;
            continue;
          }
        }
        const path = "/pages/nodes/" + encodeURIComponent(page.id);
        const adjust = page.trigger && page.trigger.budget !== policy.budget;
        // Refresh accepts only mode. Restore the online budget even if the native operation fails.
        const source_query = upgradeQuery?.(page.description ?? "");
        if (adjust || source_query) await request("PATCH", path, {
          ...(adjust && { trigger: { budget: policy.budget } }), ...(source_query && { source_query }),
        });
        try {
          const op = await request("POST", "/mental-models/" + encodeURIComponent(page.mental_model_id) + "/refresh",
            page.is_stale || policy.refresh === "full" ? { mode: "full" } : {});
          await waitFor(async () => {
            const status = await request("GET", "/operations/" + encodeURIComponent(op.operation_id));
            if (["failed", "cancelled"].includes(status.status)) throw new Error("Hindsight refresh failed");
            return status.status === "completed";
          });
        } finally {
          if (adjust) await request("PATCH", path, { trigger: page.trigger });
        }
      }
      return reused;
    },
  };
}
