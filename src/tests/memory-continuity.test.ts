import { expect, test } from "bun:test";
import { comparisons, reviewTopics, selectBatch } from "../memory/dreaming/batch";
import { dreamConfig } from "../memory/dreaming/config";
import { compile, propose } from "../memory/dreaming/plan";
import { packSources } from "../memory/dreaming/sources";
import { topicBank } from "../memory/hindsight/store";
import { legacyTopicContext } from "../memory/recall";
import { decideTopics, shortlist } from "../memory/topics";
import { generated, MockLanguageModelV4 } from "./model";

const topic = (title: string) => ({ id: "topic:" + crypto.randomUUID(), title, scope: title });
const fact = (topic: string, id: string) => ({ id, topic, document: id, source: id, text: id, time: id });
const model = (result: object) => new MockLanguageModelV4({
  doGenerate: generated({ type: "text", text: JSON.stringify(result) }),
});
const config = dreamConfig.parse({ deep: { topicBatch: 2 } });

test("an explicitly named subject keeps its candidate slot even with noisy semantic hits", async () => {
  const all = Array.from({ length: 30 }, (_, i) => topic("培训项目第" + i + "期"));
  const turns = all.slice(-5).map(({ id, title }) => ({
    id, user: title + "的资料到了", explicit: false, sessionId: "s", timestamp: "", assistant: "",
  }));
  const picked = await shortlist(all, all.slice(0, 2).map(t => t.id), turns, async () => all.slice(2, 8).map(t => t.id));
  expect(picked).toHaveLength(12);
  for (const t of all.slice(-5)) expect(picked).toContain(t);
});

test("an online update cannot shrink the identity of an existing matter", async () => {
  const original = topic("修复家里的老相机");
  const turn = { id: "1", user: "快门零件还没确定。", timestamp: "2026-11-01", assistant: "", sessionId: "s", explicit: false };
  const decision = await decideTopics(model({ communication: [], ignore: [], defer: [], groups: [
    { target: 1, title: "快门零件", scope: "快门", facts: [{ turn: 1, text: turn.user, entities: [] }] },
  ] }), [turn], [], [original]);
  expect(decision.groups[0]).toMatchObject(original);
  expect(decision.groups[0].facts[0].source.id).toBe(turn.id);
});

test("a full batch can pair distant pages without consuming the displaced user turn", () => {
  const topics = ["星砂研讨会场地", "家用空调", "星砂研讨会嘉宾", "法国旅行"].map(topic);
  const facts = topics.map((t, i) => fact(t.id, String(i)));
  const ids = topics.map(t => t.id);
  const rows = facts.slice(0, 2).map(f => ({ id: f.id, topics: [f.topic], created: new Date(), content: f.text }));
  const batch = packSources(rows, config.deep, "s");
  const first = selectBatch({ topics, facts }, config.deep, ids, [], batch, true);
  expect(first.facts.map(f => f.id)).toEqual(["0", "2"]);
  expect(first.reviewed).toEqual(["0"]);
  expect(first.sources.map(s => s.id)).toEqual(["0"]);
  const second = selectBatch({ topics, facts }, config.deep, first.remaining, first.seen,
    packSources(rows.slice(1), config.deep, "s"), true);
  expect(second.reviewed).toEqual(["1"]);
  expect(second.facts.map(f => f.id)).toEqual(["1", "3"]);
  expect(second.remaining).toEqual([]);
  expect([...reviewTopics(topics, ids, { ...config.deep, merge: false }, true)]).toEqual(ids.slice(0, 2));
  expect([...reviewTopics(topics, ids, { ...config.deep, neighborThreshold: 1 }, true)]).toEqual(ids.slice(0, 2));
});

test("an older neighbor with no pending changes cannot starve a small daily fact budget", () => {
  const topics = [topic("Spring concert venue"), topic("Spring concert time")];
  const [a,b] = topics;
  const facts = [fact(a.id, "1"), fact(b.id, "2")];
  const p = { ...config.daily, factBatch: 1, topicBatch: 2 };
  const batch = selectBatch({ topics, facts }, p, [b.id], [], packSources([], p, "s"), false);
  expect(batch.facts.map(f => f.id)).toEqual(["2"]);
  expect(batch.remaining).toEqual([]);
});

test("matching titles cannot authorize a merge across versions with a negative comparison", async () => {
  const topics = [topic("夜航计划第一版"), topic("夜航计划第二版")];
  const facts = topics.map((t, i) => fact(t.id, String(i)));
  const review = { topics, facts, now: new Date(), sources: [] };
  expect(comparisons(topics, config.deep)).toEqual([[1, 2]]);
  for (const relation of ["same", "distinct", "uncertain"]) {
    const llm = model({ ownership: [1, 2].map(topic => ({ topic, canonicalTopic: 1, matter: "夜航" })),
      comparisons: [{ left: 1, right: 2, sharedSubject: "夜航", distinguishingEvidence: "", relation }],
      edits: relation === "same" ? [] : [{ op: "move", fact: 2, topic: 1, title: "", scope: "", text: "", support: [] }] });
    const plan = compile(review, config.deep, await propose(llm, review, config.deep, 2000));
    expect(plan.changes.length).toBe(relation === "same" ? 1 : 0);
    expect(llm.doGenerateCalls).toHaveLength(1);
  }
});

test("recall follows the named subject to a fresh sibling page and rejects foreign or retired facts", async () => {
  const [a,b,c] = ["银叶春游路线","银叶春游集合点","银叶秋游集合点"].map(topic);
  const item = (tag: string, text: string) => ({ tags: [tag], state: "valid", fact_type: "world", text });
  let fail = false;
  const tags: string[][] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/recall")) return Response.json({ results: [{ text: "银叶春游路线经北门", tags: [a.id] }] });
    if (url.pathname.endsWith("/tree")) return Response.json({ roots: [a,b,c].map(t => ({ id: t.id, name: t.title, tags: [t.id] })) });
    if (url.pathname.endsWith("/list")) {
      tags.push(url.searchParams.getAll("tags"));
      if (fail) return new Response("", { status: 503 });
      const items = [item(b.id, "〔序1〕银叶春游集合点是东门"), item(b.id, "〔序2〕银叶春游已改到南门"),
        item("past:" + a.id, "银叶春游作废"), item(c.id, "银叶春游错误归属"), item(a.id, "别的事")];
      return Response.json({ items, total: items.length });
    }
    return Response.json({ results: [] });
  } });
  try {
    const bank = topicBank(server.url.origin, undefined, "test");
    const read = () => legacyTopicContext(bank, "银叶春游的集合点和路线怎么样？");
    const result = await read();
    expect(new Set(tags[0])).toEqual(new Set([a.id, b.id]));
    expect(result).toContain("经北门");
    expect(result).toContain("东门");
    expect(result.indexOf("南门")).toBeGreaterThanOrEqual(0);
    expect(result.indexOf("南门")).toBeLessThan(result.indexOf("东门"));
    expect(result).not.toMatch(/序|作废|错误归属|别的事/);
    fail = true;
    expect(await read()).toContain("经北门");
  } finally { await server.stop(true); }
});

test("automatic refresh is coalesced, an archived page cannot block a new namesake", async () => {
  const page = topic("冬季进修");
  const created: { trigger: unknown; name: string; tags: string[] }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.url.endsWith("/tree")) return Response.json({ roots: [{ name: page.title, tags: ["archive:old"], id: "old" }] });
    if (req.url.endsWith("/pages")) {
      created.push(await req.json());
      return Response.json({ page_id: "new" });
    }
    return new Response(null, { status: 400 });
  } });
  try {
    const bank = topicBank(server.url.origin, undefined, "test", 5000, { ...config, pageRefreshSeconds: 15 });
    await bank.maintenance.apply({ kind: "page", to: page });
    expect(created[0].trigger).toMatchObject({ min_refresh_interval_seconds: 15, refresh_after_consolidation: true });
    expect(created[0].name).not.toBe(page.title);
    expect(created[0].tags).toEqual([page.id]);
  } finally { await server.stop(true); }
});

test("unchanged page settings and scope round-trip without repeated rebuilds", async () => {
  const entry = { ...topic("旧楼翻修"), scope: "屋顶材料" };
  const roots: object[] = [];
  const writes: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.url.endsWith("/tree")) return Response.json({ roots });
    const page = await req.json();
    writes.push(page.source_query);
    roots.push({ id: "p", ...page, description: page.source_query });
    return Response.json({ page_id: "p" });
  } });
  try {
    const bank = topicBank(server.url.origin, undefined, "test", 5000, { ...config, pageMode: "current" });
    await bank.maintenance.apply({ kind: "page", to: entry });
    await bank.maintenance.apply({ kind: "page", to: entry });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain(entry.scope);
    expect((await bank.directory())[0].scope).toBe(entry.scope);
  } finally { await server.stop(true); }
});

test("an unambiguous title in both source and fact repairs a shifted candidate index without splitting other facts",async()=>{
  const all=[topic("Spring Archive"),topic("Winter Archive")];
  const turns=["Winter Archive moved upstairs.","Spring Archive opens tomorrow.","The key is in the safe."].map((user,i)=>({
    id:String(i),user,sessionId:"s",timestamp:"",assistant:"",explicit:false,
  }));
  const fact=(turn:number,text=turns[turn-1].user)=>({turn,text,entities:[]});
  const output={ignore:[],defer:[],communication:[],groups:[
    {...all[0],target:1,facts:[fact(1),fact(2),fact(3,"Winter Archive key in safe")]},
  ]};
  const groups=(await decideTopics(model(output),turns,[],all)).groups;
  expect(groups.find(g=>g.id===all[1].id)?.facts.map(f=>f.source.id)).toEqual(["0"]);
  expect(groups.find(g=>g.id===all[0].id)?.facts.map(f=>f.source.id)).toEqual(["1","2"]);
  const ambiguous=await decideTopics(model(output),turns,[],[...all,topic("Winter Archive")]);
  expect(ambiguous.groups).toHaveLength(1);
});
