import type Redis from "ioredis";
import { untrusted } from "../../context/untrusted";
import { deniedDocuments, hiddenPages } from "../barrier";
import type { Database } from "../../db";
import { directory, named, type Request } from "./catalog";
import { available, type Command } from "./suggestions";

type View = { version: string; expires: number; count: number; message: string };
type Store = Pick<Redis, "get" | "eval">;

// Only the server interprets the user's bounded selection. The model cannot
// supply an ordinal, page ID, title, source material or authorization.
export function pageControls(db: Database, redis: Store, prefix: string, bank: string, session: string,
  request: Request) {
  const root = prefix + ":topics:" + bank;
  const viewKey = root + ":shown:" + session;
  let view: Omit<View, "message"> | undefined;
  let titles: string[] = [];
  return {
    async show() {
      const catalog = await directory(request, true);
      const current = await available(redis, root, request, await deniedDocuments(db, bank), catalog.pages);
      titles = current?.pool.drafts.map(d => d.title) ?? [];
      if (current) view = { version: current.version, count: titles.length, expires: Date.now() + 600000 };
      return { suggestions: titles.map((name, index) => ({ number: index + 1, title: untrusted(name) })),
        guidance: "Show numbered titles exactly in this order. Explain that chosen pages are shared in Main and Side. " +
          "Use 整理第一条 or 拒绝第一条 in the next turn. Suggestions are not pages or user statements." };
    },
    async shown(message: string, reply: string) {
      if (!view || !titles.length) return;
      // Never authorize an ordinal for an omitted or reordered display.
      let last = -1;
      if (titles.length > 1) {
        const labels = reply.split("\n").filter(line => titles.some(title => line.includes(title)));
        if (labels.length !== titles.length || labels.some((line, i) =>
          !line.includes(titles[i]) || !line.replace(/[*#\s]/g, "").startsWith(String(i + 1)))) return;
      }
      for (const title of titles) {
        const index = reply.indexOf(title);
        if (index <= last || index !== reply.lastIndexOf(title)) return;
        last = index;
      }
      await redis.eval("return redis.call('set',KEYS[1],ARGV[1],'EX',600)", 1, viewKey, JSON.stringify({ ...view, message }));
    },
    async resolve(text: string, previous?: string): Promise<Command | undefined> {
      const input = text.normalize("NFKC").trim();
      const lock = /^(?:请)?(锁定|解锁)《([^《》\n]+)》[。!！]?$/.exec(input);
      if (lock) {
        const page = named((await directory(request, true)).pages, lock[2]);
        if (page && !(await hiddenPages(db, bank)).has(page.pageId))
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
      return { action: ["整理", "选择"].includes(match[1]) ? "accept" : "reject",
        version: v.version, index, expires: v.expires };
    },
  };
}

export const referencesSelection = (text: string) => /第\s*[一二三四五六七八九十\d]+\s*[个条项]|候选|^\s*(请)?(锁定|解锁)《/.test(text.normalize("NFKC"));
