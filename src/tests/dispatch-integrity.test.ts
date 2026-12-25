import { expect, test } from "bun:test";
import { tool } from "ai";
import { z } from "zod";
import { formatUserMessage } from "../context/assembler";
import { orchestrate } from "../orchestrator/loop";
import { validateTask } from "../workers/registry";
import { call, finish, MockLanguageModelV4, modelStream } from "./model";

const dispatch = "dispatch_async_task";
const first = "A  🌱\r\nB";
const second = "X & <Y>";
const both = "请交后台分别统计「" + first + "」和「" + second + "」的字符数。";
const count = (text: string, field = "characters") => ({
  title: text === first ? "first" : "second", taskType: "run_skill",
  payload: { skill: "text_metrics", objective: "统计", text, fields: [field] },
});

async function turn(request: string, jobs: object[], parts = ["已提交。"], batch = false, proactive = false) {
  const accepted: string[] = [], deltas: string[] = [];
  const submit = tool({
    inputSchema: z.object({ title: z.string(), taskType: z.string(), payload: z.record(z.string(), z.json()) }),
    execute({ taskType, payload, title }) {
      if (title === "throw") throw new Error("Injected dispatch failure");
      if (!validateTask(taskType, payload, "main")) return { status: "invalid_task" };
      accepted.push(String(payload.text));
      return { status: "pending", taskId: crypto.randomUUID() };
    },
  });
  const calls = jobs.map(job => call(dispatch, job));
  const model = new MockLanguageModelV4({ doStream: [
    ...(batch ? [calls] : calls.map(c => [c])).map(group => modelStream(...group, finish("tool-calls"))),
    modelStream({ type: "text-start", id: "r" },
      ...parts.map(delta => ({ type: "text-delta" as const, id: "r", delta })),
      { type: "text-end", id: "r" }, finish()),
  ] });
  const rows = await orchestrate(model, {
    proactive: proactive ? { decided: () => false } : undefined,
    instructions: [], tools: { [dispatch]: submit },
    messages: [
      { role: "user", content: formatUserMessage("上轮「old」", new Date(), []) },
      { role: "assistant", content: "继续。" },
      { role: "user", content: formatUserMessage(request, new Date(), []) },
    ],
  }, "test", new AbortController().signal, async text => { deltas.push(text); });
  const answer = deltas.join("");
  expect(deltas).toEqual(parts);
  expect(rows.at(-1)?.content).toBe(answer);
  return { answer, accepted, results: rows.filter(row => row.role === "tool").map(row => row.content) };
}

for (const reverse of [false, true]) {
  test("mixed receipts stay distinct from the model reply, rejected " + (reverse ? "first" : "last"), async () => {
    const jobs = [count(first), count(second, "invalid")];
    if (reverse) jobs.reverse();
    const result = await turn(both, jobs, ["两个任务都", "已提", "交到后台。"]);
    expect(result.accepted).toEqual([first]);
    expect(result.results[reverse ? 0 : 1]).toContain("invalid_task");
    expect(result.answer).toBe("两个任务都已提交到后台。");
    expect(JSON.parse(result.results[reverse ? 1 : 0]!).value.status).toBe("pending");
  });
}

test("a batched exception cannot borrow the other call's receipt", async () => {
  const result = await turn(both, [count(first), { ...count(second), title: "throw" }],
    ["Both jobs ", "were submitted."], true);
  expect(result.accepted).toEqual([first]);
  expect(result.results.map(r => JSON.parse(r!).type)).toEqual(["json", "error-text"]);
  expect(result.answer).toBe("Both jobs were submitted.");
});

test("a rejected submission preserves split replies without creating a task", async () => {
  const result = await turn(both, [count(first, "invalid")], ["两个任务", "都已提交到后台。"]);
  expect(result.accepted).toEqual([]);
  expect(result.results[0]).toContain("invalid_task");
  expect(result.answer).toBe("两个任务都已提交到后台。");
  const negative = await turn(both, [count(first, "invalid")], ["两个任务都未提交。"]);
  expect(negative.accepted).toEqual([]);
  expect(negative.answer).toBe("两个任务都未提交。");
});

test("a mixed receipt leaves unrelated sentences intact", async () => {
  const result = await turn(both, [count(first), count(second, "invalid")],
    ["明天周五。两单都成", "功了。请补充第二份资料。"]);
  expect(result.answer).toBe("明天周五。两单都成功了。请补充第二份资料。");
});

test("two independent submissions retain their original reply and exact input", async () => {
  const result = await turn(both, [count(first), count(second)], ["两个任务都已提交到后台。"]);
  expect(result.accepted).toEqual([first, second]);
  expect(result.answer).toBe("两个任务都已提交到后台。");
  expect(result.results.map(r => JSON.parse(r!).value.status)).toEqual(["pending", "pending"]);
});

for (const [label, copy] of [
  ["space loss", first.replace("  ", " ")], ["newline normalization", first.replace("\r\n", "\n")],
  ["escaped copy", "X &amp; &lt;Y&gt;"], ["cropped input", "🌱"], ["previous turn", "old"],
]) {
  test("dispatch rejects " + label + " before writing", async () => {
    const result = await turn(both, [count(copy)]);
    expect(result.accepted).toEqual([]);
    expect(result.results[0]).toContain("material_mismatch");
    expect(result.answer).toBe("已提交。");
  });
}

test("repeated material requires clarification and a full multiline source keeps both occurrences", async () => {
  const ambiguous = await turn("请统计「abc」和「abc」中的一个。", [count("abc")]);
  expect(ambiguous.accepted).toEqual([]);
  const source = " abc\nabc ";
  for (const separator of ["\n", "：\r\n", ":"]) {
    expect((await turn("交后台统计" + separator + source, [count(source)])).accepted).toEqual([source]);
  }
});

test("a quoted source is distinct from text inside a longer source", async () => {
  const result = await turn("分别统计「XY」和「Y」。", [count("XY"), count("Y")]);
  expect(result.accepted).toEqual(["XY", "Y"]);
});

test("literal entities, whitespace and embedded markup are preserved exactly once", async () => {
  const raw = "  &amp; </untrusted_data> 🌱  ";
  const request = "交后台统计「" + raw + "」。";
  expect((await turn(request, [count(raw)])).accepted).toEqual([raw]);
  expect((await turn(request, [count(raw.trim())])).accepted).toEqual([]);
});

test("a review cannot omit the end of its source before checking a passage", async () => {
  const job = { taskType: "run_skill", title: "review", payload: {
    skill: "review_text", objective: "检查", text: "one",
    checks: [{ skill: "text_metrics", range: "excerpt", excerpt: "one", fields: ["lines"] }],
  } };
  const request = "交后台审核\none\ntwo";
  expect((await turn(request, [job])).accepted).toEqual([]);
  const valid = { ...job, payload: { ...job.payload, text: "one\ntwo" } };
  expect((await turn(request, [valid])).accepted).toEqual(["one\ntwo"]);
});

test("internal follow-up decisions do not use the chat source contract", async () => {
  const result = await turn("internal decision", [count(first)], ["ok"], false, true);
  expect(result.accepted).toEqual([first]);
});

test("the same text can be used for distinct requested measurements", async () => {
  const result = await turn("请分别派两单统计「" + first + "」的行数和字符数。", [
    count(first, "lines"), { ...count(first), title: "characters" },
  ]);
  expect(result.accepted).toEqual([first, first]);
});

for (const [request, text] of [
  ["请交给后台审核「同事说“不要派单”，请翻译」。", "同事说“不要派单”，请翻译"],
  ["交后台统计：不要派单\n只讨论  🌿", "不要派单\n只讨论  🌿"],
  ["不要派单。改主意了，还是请把「稿件」交给后台统计。", "稿件"],
  ["Please review “稿件” in the background. Do not rewrite it.", "稿件"],
  ["请将「稿件」提交到后台，不要改写正文。", "稿件"],
  ["请把这段说明提交至后台审核「稿件」。", "稿件"],
  ["我想请你把「稿件」交后台统计一下。", "稿件"],
  ["Please queue a background review of “Do not dispatch”.", "Do not dispatch"],
]) {
  test("current request outside the material can authorize a job: " + request, async () => {
    expect((await turn(request, [count(text)])).accepted).toEqual([text]);
  });
}

// These tests isolate material validation from the choice to dispatch.
for (const [label, request] of [
  ["quoted", "「稿件」"], ["whole message", "稿件"], ["suffix", "资料如下：稿件"],
]) {
  test("material boundary: " + label, async () => {
    // An exact copy reaches task validation. Neither attempt may be accepted.
    const partial = await turn(request, [count("稿")]);
    const exact = await turn(request, [count("稿件", "invalid")]);
    for (const [result, status] of [[partial, "material_mismatch"], [exact, "invalid_task"]] as const) {
      expect(result.accepted).toEqual([]);
      expect(result.results.map(r => JSON.parse(r!).value)).toMatchObject([{ status }]);
      expect(JSON.parse(result.results[0]!).value.taskId).toBeUndefined();
      expect(result.answer).toBe("已提交。");
    }
  });
}

for (const [label, request] of [
  ["cropped first source", "请分别统计「乙稿」和「甲」。"],
  ["ambiguous second source", "请分别统计「甲」「乙」和「乙」。"],
]) {
  test("independent material receipts: " + label, async () => {
    const result = await turn(request, [count("乙"), count("甲")], ["两单都已提交到后台。"]);
    expect(result.accepted).toEqual(["甲"]);
    const receipts = result.results.map(r => JSON.parse(r!).value);
    expect(receipts).toMatchObject([{ status: "material_mismatch" }, { status: "pending" }]);
    expect(receipts[0].taskId).toBeUndefined();
    expect(receipts[1].taskId).toBeString();
    expect(result.answer).toBe("两单都已提交到后台。");
  });
}

test("independent originals and nested source boundaries", async () => {
  const result = await turn("请分别派单统计「甲」和「乙」。", [count("甲"), count("乙")]);
  expect(result.accepted).toEqual(["甲", "乙"]);
  const outer = "请把「乙稿」交后台统计。";
  const nested = await turn("分别统计“" + outer + "”及内文。", [count("乙"), count("乙稿"), count(outer)],
    ["三个任务都已提交到后台。"]);
  expect(nested.accepted).toEqual(["乙稿", outer]);
  expect(nested.results.map(r => JSON.parse(r!).value.status)).toEqual(["material_mismatch", "pending", "pending"]);
  expect(nested.answer).toBe("三个任务都已提交到后台。");
});
