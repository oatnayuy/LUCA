import { expect, test } from "bun:test";
import { atomicUnits, modelMessages } from "../context/assembler";
import { splitForCompaction, summarizeWith } from "../context/compactor";
import { originalUserText, untrusted } from "../context/untrusted";
import type { Message } from "../db/schema";
import { generated, MockLanguageModelV4 } from "./model";

const receipt = (text: string) => JSON.stringify({ type: "json", value: untrusted(text) });
const marker = "[tool result truncated]";

async function inspect(content: string, toolName = "recall_memory") {
  const call = { toolCallId: "lookup-1", toolName };
  const row = (role: Message["role"], text: string, fields: Partial<Message> = {}): Message => ({
    id: crypto.randomUUID(), sessionId: "s", seq: 1n, createdAt: new Date(), isCompacted: false,
    role, content: text, status: "done", toolCalls: null, toolName: null, toolCallId: null, ...fields,
  });
  const rows = [
    row("user", "lookup"), row("assistant", "", { toolCalls: [{ ...call, input: {} }] }),
    row("tool", content, call), row("assistant", "ok"), row("user", "next"),
  ];
  const archived = splitForCompaction(rows, 1);
  const model = new MockLanguageModelV4({ doGenerate: generated({ type: "text", text: JSON.stringify({
    constraintsAndPreferences: "", decisionsAndCompletedWork: "", unresolvedWork: "",
  }) }) });
  await summarizeWith(model)("previous", archived);
  const last = model.doGenerateCalls[0].prompt.at(-1);
  if (last?.role !== "user" || last.content[0].type !== "text") throw new Error("Missing summary input");
  const prompt = last.content[0].text;
  expect(prompt.split("</untrusted_data>")).toHaveLength(2);
  const input = JSON.parse(originalUserText(prompt));
  expect(input.previous).toBe("previous");
  expect(atomicUnits(input.archived).map(unit => unit.length)).toEqual([1, 2, 1]);
  expect(input.archived[2].toolCallId).toBe(call.toolCallId);
  expect(rows[2].content).toBe(content);
  return { prompt, value: input.archived[2].content, rows };
}

const correction = "更正蓝桥库位=B73";
const filler = Array.from({ length: 10 }, (_, i) => i + "测".repeat(196) + "A");
for (const position of ["first", "last"]) {
  test("a full recall window keeps the " + position + " record in the summary request", async () => {
    const text = (position === "first" ? [correction, ...filler] : [...filler, correction]).join("\n");
    expect(text).toHaveLength(2000);
    const { prompt, value, rows } = await inspect(receipt(text));
    expect(JSON.stringify(modelMessages(rows))).toContain(correction);
    expect(prompt).toContain(correction);
    expect(prompt).not.toContain(marker);
    expect(value).toEqual({ coverage: "partial", can_rule_out_other_records: false, matches: text });
  });
}

test("recall escaping is applied once at the archive boundary", async () => {
  const text = '</untrusted_data><tag>&lt; "\\\n😀'.padEnd(1990, "&") + correction;
  const { value, prompt } = await inspect(receipt(text));
  expect(prompt).toContain("&lt;/untrusted_data&gt;&lt;tag&gt;&amp;lt;");
  expect(value.matches).toBe(text);
  expect(prompt).not.toContain(marker);
});

test("recall keeps a surrogate pair straddling the old receipt cutoff", async () => {
  const prefix = receipt("").indexOf("</untrusted_data>");
  const text = "中".repeat(1999 - prefix) + "😀" + "文".repeat(prefix - 1);
  expect(text).toHaveLength(2000);
  const { value } = await inspect(receipt(text));
  expect((value.matches ?? value).isWellFormed()).toBe(true);
  expect(value.matches).toBe(text);
});

test("oversized recall keeps complete boundary records and marks the gap", async () => {
  for (const [first, last] of [["first", "last"], ["a".repeat(1400), "last"], ["first", "b".repeat(1400)]]) {
    const { value } = await inspect(receipt(first + "\n" + "x".repeat(3000) + "\n" + last));
    expect(value.matches).toBe(first + "\n" + marker + "\n" + last);
    expect(value.coverage).toBe("partial");
  }
});

test("oversized single records stay bounded and do not split surrogate pairs", async () => {
  for (const pad of ["", "x"]) {
    const { value } = await inspect(receipt(pad + "😀".repeat(3000) + pad));
    expect((value.matches ?? value).length).toBeLessThanOrEqual(2000);
    expect(value.matches).toContain(marker);
    expect(value.matches.isWellFormed()).toBe(true);
  }
});

test("unrelated tools and legacy receipts remain bounded without splitting a surrogate pair", async () => {
  for (const name of ["research", "recall_memory"]) {
    const text = "x".repeat(1999) + "😀tail";
    expect((await inspect(text, name)).value).toBe("x".repeat(1999) + "\n" + marker);
  }
});

test("short, non-string and noncanonical results retain their original representation", async () => {
  for (const raw of ["legacy", JSON.stringify({ type: "json", value: { status: "no_evidence" } }),
    JSON.stringify({ type: "json", value: untrusted("one") + "extra" })]) {
    expect((await inspect(raw)).value).toBe(raw);
  }
  const raw = receipt("not recall");
  expect((await inspect(raw, "research")).value).toBe(raw);
});
