import { expect, test } from "bun:test";
import { affectedScopes, dimension, signals } from "../memory/review/signals";
import { extractFacts, type Decision, type Turn } from "../memory/topics";
import { script } from "./memoryPagesFixture";

for (const [text, commitment] of [["同伴一起就餐时我一贯偏爱清淡", "一贯"], ["我跟同伴吃饭向来喜欢口味温和", "向来"]]) {
  const t: Turn = { id: crypto.randomUUID(), sessionId: crypto.randomUUID(), timestamp: new Date().toISOString(),
    assistant: "", explicit: false, scopeType: "main", user: text };
  const claim = { subject: "self", company: "group", code: "light", domain: "dining", period: "any" } as const;
  test("Standing preferences require an independent scope and duration check: " + text, async () => {
    async function extract(user = text, fields = {}, audit = {}, turn: Partial<Turn> = {}) {
      const model = script({ facts: [{ turn: 1, text: user, entities: [] }], communication: [], limits: [], ignore: [], defer: [],
        facets: [{ ...claim, turn: 1, kind: "default", quote: user, basis: user, object: "", value: "", ...fields }] },
      { ...claim, safe: true, act: "standing", ...audit });
      const result = await extractFacts(model, [{ ...t, user, ...turn }], [], 0, true);
      const row = result.facts?.[0];
      return { facet: row?.facet && JSON.parse(row.facet), reviewed: row?.reviewed, calls: model.doGenerateCalls.length };
    }
    for (const kind of ["default", "replace"]) {
      const result = await extract(text, { kind });
      expect(result).toMatchObject({ calls: 2, reviewed: true, facet: { kind, origin: "main", company: "group", code: "light" } });
    }
    // Unbound evidence must not reach the verifier. A failed check must not leak into the ordinary snapshot.
    expect(await extract(text, { quote: "不相干" })).toMatchObject({ calls: 1, facet: undefined });
    for (const result of [await extract(text, {}, { company: "family" }),
      await extract(text.replace(commitment, ""), {}, { safe: false, act: "reject" })])
      expect(result).toEqual({ calls: 2, reviewed: true, facet: undefined });
    for (const subject of ["other", "sensitive", "uncertain"])
      expect(await extract(text, { subject })).toMatchObject({ calls: 1, facet: undefined });
    for (const flag of [{ scopeType: "side" as const }, { truncated: true }, { noPage: true }])
      expect((await extract(text, {}, {}, flag)).facet).toBeUndefined();
    for (const pre of ["假如", "这次", "她说", "转述", "禁止保存"])
      expect(await extract(pre + text)).toMatchObject({ calls: 1, facet: undefined });
  });

  test("Legacy receipts preserve provenance and reject unsafe or temporary evidence: " + text, () => {
    type Learning = NonNullable<Decision["learning"]>[number];
    const replay = (fields: Partial<Learning> = {}, source = t) => signals([source], {
      learning: [{ ...claim, span: text, turn: 1, duration: "lasting", mode: "prefer", kind: "explicit", basis: text, ...fields }],
      facts: [{ text, source, entities: [] }], groups: [], candidates: [], deferred: [], ignored: [],
    });
    const receipts = replay();
    expect(affectedScopes(receipts, {})).toEqual([dimension("light", claim)]);
    expect(affectedScopes(receipts, {})).not.toContain(dimension("light", { ...claim, company: "solo" }));
    expect(JSON.parse(receipts[0].content)).toMatchObject({ kind: "explicit", mode: "prefer", origin: "main" });
    expect(JSON.parse(replay({ mode: "replace" })[0].content)).toMatchObject({ kind: "explicit", mode: "replace" });
    expect(JSON.parse(replay({ kind: "inferred" })[0].content).kind).toBe("inferred");
    expect(JSON.parse(replay({}, { ...t, scopeType: "side" })[0].content)).toMatchObject({ kind: "inferred", origin: "side" });
    expect(replay({ duration: "once" })).toBeEmpty();
    expect(replay({ kind: "sensitive" })).toBeEmpty();
    expect(replay({ subject: "other" })).toBeEmpty();
    expect(replay({ basis: "不相干" })).toBeEmpty();
    expect(replay({}, { ...t, truncated: true })).toBeEmpty();
    expect(replay({}, { ...t, noPage: true })).toBeEmpty();
    for (const pre of ["假如", "这次", "她说", "转述", "禁止保存"]) expect(replay({}, { ...t, user: pre + text })).toBeEmpty();
  });
}
