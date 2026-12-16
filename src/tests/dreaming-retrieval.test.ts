import { expect, test } from "bun:test";
import { dreamConfig } from "../memory/dreaming/config";
import { selectBatch } from "../memory/dreaming/batch";
import { compile, propose } from "../memory/dreaming/plan";
import { verifyPlacements } from "../memory/dreaming/placement";
import { relatedFacts } from "../memory/dreaming/relatedFacts";
import { packSources } from "../memory/dreaming/sources";
import type { Review } from "../memory/dreaming/types";
import { maintenance } from "../memory/hindsight/maintenance";
import { generated, MockLanguageModelV4 } from "./model";

const topic = (id: string, title: string) => ({ id, title, scope: title });
const fact = (topic: string, id: string, text: string) => ({ id, topic, source: id, document: id, text, time: id });
const p = dreamConfig.parse({ daily: { topicBatch: 3 }, deep: { topicBatch: 2 } });
const topics = [topic("a", "校刊设计"), topic("b", "校刊设计费用"), topic("c", "冬令营"), topic("d", "花园")];
const facts = [fact("a", "1", "照相的地点改为紫竹湖东站。"), fact("b", "2", "排版价格未定。"),
  fact("c", "3", "清晨在紫竹湖东站集合。"), fact("d", "4", "两株葡萄")];
const snapshot = { topics, facts };
const row = (i: number) => ({ id: facts[i].id, topics: [facts[i].topic], created: new Date(), content: facts[i].text });

test("a changed fact can bring in an unchanged older page alongside the title match", async () => {
  const links = await relatedFacts(snapshot, p.daily, ["a"], ["1"], [], false);
  expect(links).toEqual([{ from: "a", to: "c", fact: "1" }]);
  const pending = packSources([row(0), row(3)], p.daily, "s");
  const batch = selectBatch(snapshot, p.daily, pending.topics, [], pending, false, links);
  expect(batch.topics.map(t => t.id)).toEqual(["a", "b", "c"]);
  expect(batch.remaining).toEqual(["d"]);
  expect(batch.reviewed).toEqual(["1"]);
  expect(batch.sources.map(s => s.id)).toEqual(["1"]);
  expect(await relatedFacts(snapshot, p.daily, ["a"], ["2"], [], false)).toEqual([]);
  expect(await relatedFacts(snapshot, p.daily, ["a"], ["1"], ["1"], false)).toEqual([]);
});

test("deep fact matches can span batches and never resurrect completed pages", async () => {
  const todo = ["c", "d", "a", "b"];
  const links = await relatedFacts(snapshot, p.deep, todo, [], [], true);
  const batch = selectBatch(snapshot, p.deep, todo, [], packSources([], p.deep, "s"), true, links);
  expect(batch.topics.map(t => t.id)).toEqual(["a", "c"]);
  expect(batch.remaining).toEqual(["d", "b"]);
  expect(await relatedFacts(snapshot, p.deep, ["c", "d", "b"], [], [], true)).toEqual([]);
  expect(await relatedFacts(snapshot, p.deep, ["a", "c"], [], [], true))
    .toContainEqual({ from: "a", to: "c", fact: "1" });
});

test("semantic retrieval only admits live IDs from the same section and observes its budget", async () => {
  const style = "topic:communication:x";
  const data = { topics: [...topics, topic(style, "语气")], facts: [
    fact("a", "x", "aerodrome"), fact("b", "y", "landing strip"), fact("c", "z", "unrelated"),
    fact(style, "s", "informal"), fact("archived", "o", "removed"),
  ] };
  let calls = 0;
  const search = async (_: string, timeout: number) => {
    calls++;
    expect(timeout).toBe(800);
    return ["missing", "s", "o", "x", "y", "z"].map((id,i) => ({ id, similarity: 1 - i / 10 }));
  };
  const policy = { ...p.daily, factQueryLimit: 1, factTimeoutMs: 800 };
  const find = (overrides = {}) => relatedFacts(data, { ...policy, ...overrides }, ["a"], ["x"], [], false, search);
  expect(await find()).toEqual([{ from: "a", to: "b", fact: "x" }]);
  expect(await find({ factSimilarity: 0.7 })).toEqual([]);
  for (const overrides of [{ merge: false }, { factNeighbors: 0 }, { factQueryLimit: 0 }]) {
    expect(await find(overrides)).toEqual([]);
  }
  expect(calls).toBe(2);
  await relatedFacts(data, policy, ["a", "b"], ["x", "y"], [], false, search);
  expect(calls).toBe(3);
  const outage = async () => { throw new Error("timeout"); };
  expect(await relatedFacts(data, policy, ["a"], ["x"], [], false, outage)).toEqual([]);
});

test("Hindsight native search uses only world facts with actual semantic scores", async () => {
  const service = maintenance(async (method, path, data, timeout) => {
    expect([method, path, timeout]).toEqual(["POST", "/memories/recall", 600]);
    expect(data).toMatchObject({ query: "read", types: ["world"] });
    return { results: [
      { id: "1", type: "world", scores: { semantic: 0.8 } },
      { id: "2", type: "observation", scores: { semantic: 0.9 } },
      { id: "3", type: "world", scores: { semantic: null } },
    ] };
  }, async () => [], async () => {}, 1000);
  expect(await service.searchFacts!("read", 600)).toEqual([{ id: "1", similarity: 0.8 }]);
});

const review: Review = {
  topics: topics.slice(0, 2), sources: [], now: new Date(),
  facts: [fact("a","1","松鼠周刊的发行日改到周二"),fact("a","2","松鼠月刊的定价为十元"),
    fact("b","3","松鼠周刊的定价为五元")],
  factLinks: [{ from:"a", to:"b", fact:"1" }],
};
const json = (o: object) => generated({ type: "text", text: JSON.stringify(o) });
const names = (...subjects: string[]) => json({ items: subjects.map((subject, i) => ({ item: i + 1, subject })) });

test("distinct pages stay separate while one independently supported misfiled fact can move", async () => {
  const model = new MockLanguageModelV4({ doGenerate: [json({
    comparisons: [{ left: 1, right: 2, sharedSubject: "", distinguishingEvidence: "不同刊物", relation: "distinct" }],
    ownership: [1, 2].map(topic => ({ topic, canonicalTopic: topic, matter: String(topic) })),
    edits: [{ op:"move", fact:1, topic:1, support:[], title:"", scope:"", text:"" }],
  }), names("松鼠周刊","松鼠月刊","松鼠周刊")] });
  const plan = compile(review, p.daily, await propose(model, review, p.daily, 1000));
  expect(plan.changes).toEqual([{ kind:"move",document:"1",from:"a",to:"b" }]);
  expect(model.doGenerateCalls).toHaveLength(2);
});

test("a model guess, ambiguous name, missing source, or disabled check cannot move a fact", async () => {
  for (const result of [names("虚构","松鼠月刊","虚构"), names("松鼠","松鼠","松鼠"), names("","月刊","周刊"),
    names("松鼠周刊","松鼠月刊")]) {
    const model = new MockLanguageModelV4({ doGenerate: result });
    expect(await verifyPlacements(model, review, [], 1000, 1)).toEqual([]);
  }
  const model = new MockLanguageModelV4();
  expect(await verifyPlacements(model, { ...review, incompleteSources: new Set(["1"]) }, [], 1000, 1)).toEqual([]);
  expect(await verifyPlacements(model, { ...review, facts: review.facts.slice(0, 2) }, [], 1000, 1)).toEqual([]);
  expect(await verifyPlacements(model, review, [], 1000, 0)).toEqual([]);
  expect(model.doGenerateCalls).toHaveLength(0);
});
