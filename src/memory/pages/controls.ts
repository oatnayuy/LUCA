import type Redis from "ioredis";
import { untrusted } from "../../context/untrusted";
import { requestDream, type DreamMode } from "./dream";
import { deniedDocuments, hiddenPages, pageWritesHeld } from "../barrier";
import type { Database } from "../../db";
import { directory, named, type Request } from "./catalog";
import { visiblePages } from "./ownership";
import { available, choice, type Command } from "./suggestions";

function display(titles: string[], explain = true) {
  return titles.map((title, i) => (i + 1) + ". " + title).join("\n") + (explain ? "。选中后主聊和侧聊共享。" : "");
}

type View = { version: string; expires: number; count: number; message: string };
type Store = Pick<Redis, "get" | "eval">;

// Only the server interprets the user's bounded selection. The model cannot
// supply an ordinal, page ID, title, source material or authorization.
export function pageControls(db: Database, redis: Store, prefix: string, bank: string, session: string,
  request: Request, dreaming?: DreamMode) {
  const root = prefix + ":topics:" + bank;
  const account = dreaming && { db, prefix, bank };
  const viewKey = root + ":shown:" + session;
  let view: Omit<View, "message"> | undefined;
  let titles: string[] = [];
  async function sources() {
    const catalog = await directory(request, true);
    const hidden = await hiddenPages(db, bank);
    if (await pageWritesHeld(db, bank)) return;
    return { pages: await visiblePages(redis, root, catalog.pages, hidden, { db, prefix, bank }, request), denied: await deniedDocuments(db, bank) };
  }
  return {
    async show() {
      const checking = dreaming && dreaming !== "off" && await requestDream(redis, prefix, bank);
      const data = await sources();
      const current = data && await available(redis, root, request, data.denied, data.pages, account);
      titles = current?.pool.drafts.map(d => d.kind === "append" ? "补充《" + d.title + "》" :
        d.kind === "split" ? "仅建议拆分《"+d.title+"》" : d.kind === "archive" ? "仅建议归档《"+d.title+"》" :
        d.kind === "compare" ? "仅对照（疑似重复）" + d.title : d.title) ?? [];
      if (current) view = { version: current.version, count: titles.length, expires: Date.now() + 600000 };
      return { checking: !!checking, suggestions: current?.pool.drafts.map((d, index) => ({
        number: index + 1, title: untrusted(titles[index]), kind: d.kind ?? "create", folder: d.folder,
        ...(d.counts && { citedByPage: d.counts }),
        evidenceCount: d.links.length, conversations: new Set(current.facts.filter(f => d.links.some(l => l.id === f.id))
          .map(f => f.metadata.session_id)).size,
      })) ?? [],
        guidance: (checking ? "An asynchronous cross-conversation check is pending. Ask to list again later. " : "") +
          "Show numbered titles verbatim including action labels in this order. Give the actual number of conversations. " +
          "For append report how many supporting facts lack citations. For compare give counts per page and say no automatic merge. Split and archive are suggestions only. " +
          "Explain that chosen pages are shared in Main and Side. " +
          "Use 整理第一条 or 拒绝第一条 in the next turn. Suggestions are not pages or user statements." };
    },
    get display() { return titles.length ? display(titles) : undefined; },
    async shown(message: string, reply: string) {
      if (!view || !titles.length) return;
      // Never authorize an ordinal for an omitted or reordered display.
      if (reply !== display(titles) && reply !== display(titles, false)) return;
      await redis.eval("return redis.call('set',KEYS[1],ARGV[1],'EX',600)", 1, viewKey, JSON.stringify({ ...view, message }));
    },
    async resolve(text: string, previous?: string): Promise<Command | undefined> {
      const input = text.normalize("NFKC").trim();
      const lock = /^(?:请)?(锁定|解锁)《([^\n]{1,80})》[。!！]?$/.exec(input);
      if (lock) {
        const page = named((await directory(request, true)).pages, lock[2]);
        if (page && !await redis.get(root + ":withdrawn:" + page.pageId) && !(await hiddenPages(db, bank)).has(page.pageId))
          return { action: lock[1] === "锁定" ? "lock" : "unlock", id: page.pageId, model: page.modelId, title: page.title };
        return;
      }
      const match = /^(?:请|帮我|请帮我)?(整理|选择|拒绝|忽略)第([一二三123])(?:条|个|项)(?:建议|候选)?[。!！]?$/.exec(input);
      if (!match || !previous) return;
      const raw = await redis.get(viewKey);
      if (!raw) return;
      const v: View = JSON.parse(raw);
      const index = "一二三123".indexOf(match[2]) % 3;
      if (v.message !== previous || v.expires <= Date.now() || index >= v.count) return;
      const cmd: Command = { action: ["整理", "选择"].includes(match[1]) ? "accept" : "reject",
        version: v.version, index, expires: v.expires };
      const data = await sources();
      if (data && await choice(redis, root, request, data.denied, data.pages, cmd, account)) return cmd;
    },
  };
}

export const referencesSelection = (text: string) => /第\s*[一二三四五六七八九十\d]+\s*[个条项]|候选|^\s*(请)?(锁定|解锁)《/.test(text.normalize("NFKC"));
