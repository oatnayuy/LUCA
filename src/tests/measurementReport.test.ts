import { expect, test } from "bun:test";
import { IncompleteTaskError, withReceipts } from "../skills/completion";
import { registry, validateTask } from "../workers/registry";
import { generated, MockLanguageModelV4 } from "./model";

const review = { skill: "review_text", objective: "标出拼写错误的位置", text: "ab\neror" };
const check = { skill: "text_metrics", range: "full", fields: ["characters"] };
const mixed = { ...review, checks: [check] };
const json = { ...mixed, deliverable: { format: "json", requiredFields: ["review", "characters"] } };
const answer = (text: string) => generated({ type: "text", text });

function run(payload: Record<string, unknown>, text: string, retry?: string) {
  const model = new MockLanguageModelV4({ doGenerate: retry ? [answer(text), answer(retry), answer(retry)] : answer(text) });
  const signal = new AbortController().signal;
  const tools: string[] = [];
  const result = registry.get("run_skill")!.run({
    taskId: "measurement-test", maxSteps: 5, model, signal,
    step: fn => fn(payload, signal, "main"),
    onToolAttempt: event => tools.push(event.tool),
  });
  return { result, tools, model };
}

for (const text of [
  "字符数为99。", "字符数是99。", "全文共九十九个字符。", "字数：\n９１。", "共 3 行。",
  "行数为 6。", "共 3\n个字符。", "字数是：３６。", "字符数量 = 27", "行数：\r\n8。",
  "字符数约为 52。", "Character count is 42.", "Total lines: 8", "chars = 37", "字符数：7",
]) {
  test("mixed review cannot contribute a measurement: " + JSON.stringify(text), async () => {
    const { result, tools, model } = run(mixed, text);
    await expect(result).rejects.toBeInstanceOf(IncompleteTaskError);
    expect(tools).toEqual(["count_text"]);
    expect(model.doGenerateCalls).toHaveLength(3);
  });
}

for (const text of [
  "第 2 行需修改。", "第２行需修改。", "第 2 行：少了 1 个 r。\n建议 2 处修改。", "第 2 个字符有误。",
  "第 2 行有一个字写错。", "第一行需调整。",
  "第\n2 行需要补标点，见第 12 段。", "Line 2: fix typo #99. Score: 4/5.", "2026 年修订版有 3 个问题，建议分 2 段。",
]) {
  test("retain review references: " + JSON.stringify(text), async () => {
    const { result, tools, model } = run(mixed, text);
    expect(await result).toBe(text + "\n字符数：7");
    expect(tools).toEqual(["count_text"]);
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(model.doGenerateCalls[0].tools ?? []).toEqual([]);
  });
}

test("repair the review once without repeating the measurement", async () => {
  const { result, model, tools } = run(mixed, "第 2 行有误，字符数为99。", "第 2 行有误。");
  expect(await result).toBe("第 2 行有误。\n字符数：7");
  expect(tools).toEqual(["count_text"]);
  expect(model.doGenerateCalls).toHaveLength(2);
});

for (const obj of [
  { review: "ok", characters: 7 }, { review: "ok", char_count: 42 },
  { review: [{ comment: "ok", lineCount: 6 }] }, { review: "字符数为\n88。" },
  { review: "ok", "字数": "九十" },
]) {
  test("reserve receipt fields and inspect decoded JSON: " + JSON.stringify(obj), async () => {
    await expect(run(json, JSON.stringify(obj)).result).rejects.toBeInstanceOf(IncompleteTaskError);
  });
}

test("only the renderer adds metrics to a structured review", async () => {
  const obj = { review: [{ location: "第 2 行", ticket: "99", confidence: 0.9, issue: 99 }] };
  expect(JSON.parse(await run(json, JSON.stringify(obj)).result)).toEqual({ ...obj, characters: 7 });
});

test("a missing or incomplete receipt cannot substitute an unmeasured value", () => {
  const parts = [{ tool: "count_text", labels: { characters: "字符数" }, fields: ["characters"] }];
  expect(withReceipts("ok", parts, new Map())).toBeUndefined();
  expect(withReceipts("ok", parts, new Map([["count_text", { lines: 2 }]]))).toBeUndefined();
});

test("standalone measurements with different values on separate lines", async () => {
  const solo = { ...review, skill: "text_metrics", fields: ["characters", "lines"], text: "A😀\r\nB" };
  const { result, model } = run(solo, "unused");
  expect(await result).toBe("字符数：5\n行数：2");
  expect(model.doGenerateCalls).toHaveLength(0);
  expect(await run({ ...solo, fields: ["lines", "characters"] }, "unused").result).toBe("行数：2\n字符数：5");
});

test("standalone review and tool restrictions stay independent", async () => {
  const plain = run(review, "请核实引文“字符数为99”。");
  expect(await plain.result).toBe("请核实引文“字符数为99”。");
  expect(plain.tools).toEqual([]);
  expect(validateTask("run_skill", mixed, "side")).toBe(false);
  expect(validateTask("run_skill", { ...mixed, checks: [{ ...check, skill: "compare_options" }] }, "main")).toBe(false);
});
