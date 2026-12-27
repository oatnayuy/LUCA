import { connection, create, directory, initialize, reuse } from "../memory/pages/catalog";
import { resolve, selectPage } from "../memory/pages/selection";
import { memoryKey, memoryWriteLock } from "../memory/scope";
import type { MemorySession } from "../memory/interface";
import { createMemoryPages, folders, locked } from "../memory/pages";
import { generated, MockLanguageModelV4 } from "./model";
import { testTopicStore } from "./topicFixture";

// Register cleanup with the importing test file, not a cached helper module.
export function fixtures() {
  const redis = testTopicStore();
  return (...plans: object[]) => fixture(redis, ...plans);
}

export const mainScope = { userId: "synthetic-a", id: "session", scopeType: "main" } as const;
export const add = { action: "create", required: [1], title: "出行安排", folder: folders[4], pageId: null };
export const select = (pageId: string) => ({ action: "reuse", required: [1], pageId, title: null, folder: null });

const id = (prefix: string) => prefix + crypto.randomUUID().replaceAll("-", "");
type Page = {
  id: string; kind: string; name: string; parent_id: string; tags: string[];
  mental_model_id: string; is_stale: boolean; last_refresh_failed_at: string | null;
};
type Root = { id: string; kind: string; name: string; parent_id: null; tags: string[]; children: Page[] };
export function fact(text: string, day: number) {
  return { id: crypto.randomUUID(), type: "world", document_id: "doc-" + day, text, state: "valid",
    metadata: { message_id: "msg-" + day, session_id: "session" }, tags: [] as string[],
    mentioned_at: new Date(Date.UTC(2026, 0, day)).toISOString() };
}

export function script(...plans: object[]) {
  const model = new MockLanguageModelV4({ doGenerate: plans.map(output =>
    generated({ type: "text", text: JSON.stringify(output) })) });
  return model;
}
function fixture(redis: ReturnType<typeof testTopicStore>, ...plans: object[]) {
  const model = script(...plans);
  const banks = new Map<string, Root[]>();
  const calls: { bank: string; path: string; method: string; data: unknown }[] = [];
  const initial = fact("在北门集合。", 1);
  const state = {
    rawReview: undefined as string | undefined,
    reflect: undefined as ((query: string) => Promise<unknown>) | undefined,
    delta: [] as { id: string; updated_at: string }[], incomplete: false,
    seen: "2026-01-01T00:00:00Z", refreshed: "2026-01-02T00:00:00Z", operation: "completed", fail: "", failFolder: "", afterInsert: 201, body: "- " + initial.text,
    history: undefined as { previous_content: string; changed_at: string }[] | undefined,
    write: undefined as object | undefined,
    wrongId: false, wrongBank: false, hits: [initial], cited: [initial], rows: [initial],
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url);
    const route = url.pathname.replace(/^\/ext\/luca\/([^/]+)\/reflect$/, "/v1/default/banks/$1/review/reflect");
    const [, bank, path] = route.match(/^\/v1\/default\/banks\/([^/]+)(.*)$/)!;
    const data = req.method === "GET" ? undefined : await req.json();
    calls.push({ bank, path, method: req.method, data });
    const reply = Response.json.bind(Response);
    if ((path && path === state.fail) || (path === "/pages/folders" && data.name === state.failFolder))
      return reply({}, { status: 503 });
    if (req.method === "PUT" && path === "") {
      if (!banks.has(bank)) banks.set(bank, []);
      return reply({ bank_id: bank });
    }
    const roots = banks.get(bank);
    if (!roots) return reply({ detail: "Bank '" + bank + "' not found" }, { status: 404 });
    if (path === "/review/reflect" && state.reflect) {
      const output = await state.reflect(data.query);
      const ids = data.facts.map((f: { id: string }) => f.id);
      return reply({ nonce: data.nonce, retrieved: ids, selected: ids, text: state.rawReview ?? JSON.stringify(output),
        structured_output: output, structured_output_error: null });
    }
    if (path === "/pages/tree") return reply({ roots });
    if (path === "/pages/folders") {
      const folder = { id: id("kf-"), kind: "folder", parent_id: null, name: data.name, tags: [], children: [] };
      roots.push(folder);
      return reply(folder);
    }
    const pages = roots.flatMap(r => r.children);
    if (path === "/pages") {
      const parent = roots.find(r => r.id === data.parent_id)!;
      if (parent.children.some(p => p.name === data.name)) return reply({}, { status: 409 });
      const page = { id: id("kp-"), kind: "page", name: data.name, parent_id: parent.id, tags: [],
        mental_model_id: id("mm-"), is_stale: false, last_refresh_failed_at: null };
      parent.children.push(page);
      return reply({ page_id: page.id, mental_model_id: page.mental_model_id, operation_id: "initial" },
        { status: state.afterInsert });
    }
    const page = pages.find(p => path === "/pages/" + p.id);
    if (page) return reply({ ...page, id: state.wrongId ? id("kp-") : page.id, body: state.body });
    if (state.history && pages.some(p => path === "/mental-models/" + p.mental_model_id + "/history")) return reply(state.history);
    const model = pages.find(p => path === "/mental-models/" + p.mental_model_id);
    if (model) return reply({ ...model, id: state.wrongId ? id("mm-") : model.mental_model_id, bank_id: state.wrongBank ? "foreign" : bank,
      last_memory_seen_at: state.seen, last_refreshed_at: state.refreshed, content: state.body, is_page: true, reflect_response: { based_on: { world: state.cited }, ...(state.write && { text: state.body, outcome: "content_written" }) } });
    if (pages.some(p => path === "/mental-models/" + p.mental_model_id + "/refresh"))
      return reply({ operation_id: "explicit" });
    if (path.startsWith("/operations/")) return reply({ operation_id: path.split("/").at(-1), status: state.operation, ...state.write });
    if (path === "/memories/list") {
      const items = state.rows.map(r => ({ ...r, fact_type: r.type,
        updated_at: state.delta.find(d => d.id === r.id)?.updated_at ?? r.mentioned_at }));
      items.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
      return reply({ items: items.slice(Number(url.searchParams.get("offset")), Number(url.searchParams.get("offset")) + Number(url.searchParams.get("limit"))),
        total: items.length + Number(state.incomplete), offset: Number(url.searchParams.get("offset")) });
    }
    if (path === "/memories/recall") return reply({ results: state.hits });
    if (path === "/memories/get") return reply({ items: Object.fromEntries(state.rows.map(r => [r.id, r])),
      missing: data.ids.filter((key: string) => !state.rows.some(r => r.id === key)) });
    return reply({}, { status: 404 });
  } });
  const prefix = crypto.randomUUID();
  const options = { prefix, model, redis, baseURL: server.url.origin };
  // Exercise the native primitives with a synthetic verified source. Only
  // tests split selection and execution to force directory races.
  const pages = (scope: MemorySession, planner = model, prefix: string = options.prefix) => ({
    ...createMemoryPages({ ...options, prefix })(scope),
    async prepare(user: string) {
      const bank = memoryKey(prefix, scope);
      const signal = AbortSignal.timeout(5000);
      const request = connection(options.baseURL, undefined, bank, signal);
      const before = await directory(request);
      const choose = (catalog: typeof before) => selectPage(planner, signal, user, "organize", catalog.pages,
        [{ ...initial, type: "world" }], []);
      const choice = await choose(before);
      if ("outcome" in choice) return;
      return () => locked(redis, memoryWriteLock(prefix, bank), request, signal, async client => {
        const current = await initialize(client, await directory(client));
        const page = resolve(current.pages, choice.target);
        if (page) return reuse(client, page, choice.force);
        if (current.pages.length !== before.pages.length) {
          const next = await choose(current);
          if ("outcome" in next) throw new Error("Page selection changed");
          const match = resolve(current.pages, next.target);
          if (match) return reuse(client, match, next.force);
          return create(client, current, next.target.folder, next.target.title);
        }
        return create(client, current, choice.target.folder, choice.target.title);
      });
    },
  });
  const main = pages(mainScope);
  return { pages, main, server, options, state, calls, model, banks, first: () => [...banks.values()][0],
    async save() {
      const commit = await main.prepare("把出行安排整理成专题页。");
      if (!commit) throw new Error("Expected explicit plan");
      return commit();
    },
  };
}
