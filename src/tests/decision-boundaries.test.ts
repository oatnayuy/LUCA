import { expect, test } from "bun:test";
import { formatUserMessage, taskReference } from "../context/assembler";
import { originalUserText } from "../context/untrusted";
import { noMemoryReply } from "../memory/evidence";
import { cancel, dispatch, first, second, status } from "../../scripts/conversation-eval/cases";
import { prepare, runTurn } from "../../scripts/conversation-eval/run";
import { call, finish, MockLanguageModelV4, modelStream, reply } from "./model";

const pending = { id: first, title: "文档导出审核", status: "pending", resultSummary: null } as const;
const running = { id: second, title: "会议录音审核", status: "running", resultSummary: null } as const;
const tasks = [pending, running];
const request = "先把录音审核暂停，其他的照常。";
const date = new Date(0);
const turn = (input: string) => ({ id: "test", input, group: "test", goal: "verify", tasks: tasks.map(({ id, title }) => ({ id, title })) });
const step = (name: string, input: object) => modelStream(call(name, input), finish("tool-calls"));

test("a failed lookup describes the scope without repeating unverified information", () => {
  const zh = noMemoryReply("我选的是石榴红吗？");
  const en = noMemoryReply("Was my selection scarlet?");
  expect(zh).toContain("当前会话");
  expect(zh).not.toContain("石榴红");
  expect(en).toContain("this conversation");
  expect(en).not.toContain("scarlet");
});

test("task hints quote only shared, distinctive words, never the command or an unrelated title", () => {
  const message = formatUserMessage(request, date, tasks);
  expect(originalUserText(message)).toBe(request);
  expect(message).toContain('"targetQuote":"录音审核"');
  expect(message).not.toContain('"targetQuote":"会议录音审核"');
  expect(message.match(/"targetQuote":null/g)).toHaveLength(1);
  for (const text of ["把审核停掉。", "换个格式吧。"]) {
    expect(formatUserMessage(text, date, tasks).match(/"targetQuote":null/g)).toHaveLength(2);
  }
  const canTarget = taskReference(request, tasks);
  expect(canTarget(second, "录音审核")).toBeTrue();
  expect(canTarget(first, "录音审核")).toBeFalse();
  expect(canTarget(second, "审核")).toBeFalse();
  expect(canTarget(second, running.title)).toBeFalse();
  expect(taskReference("停止 " + first, tasks)(first)).toBeTrue();
});

test("only tasks in the latest active ledger are eligible, even when an old id is quoted", () => {
  const finished = { ...running, status: "completed" as const, resultSummary: "done" };
  const canTarget = taskReference(second, [pending, finished]);
  expect(canTarget(second)).toBeFalse();
  expect(canTarget(first)).toBeTrue();
  expect(taskReference(second, [])(second)).toBeFalse();
  expect(taskReference("stop", [pending])(second)).toBeFalse();
  expect(formatUserMessage("stop", date, [pending, finished])).not.toContain("targetQuote");
});

test("changing a task reference changes only the user suffix, including in other languages", async () => {
  const titles = [{ ...pending, title: "Plan a port visit" }, { ...running, title: "Check invoices" }];
  expect(formatUserMessage("Don't change the report", date, titles)).not.toContain('"targetQuote":"port"');
  expect(formatUserMessage("Stop the port visit", date, titles)).toContain('"targetQuote":"port visit"');
  expect(taskReference("Stop the report", titles)(first, "port")).toBeFalse();
  expect(taskReference("Stop the port visit", titles)(first, "port")).toBeTrue();
  expect(taskReference("Stop the voice service", titles)(second, "voice")).toBeFalse();
  const a = await prepare(turn(request));
  const b = await prepare(turn("改成下周吧。"));
  expect(a.context.instructions).toEqual(b.context.instructions);
  expect(a.context.messages).not.toEqual(b.context.messages);
});

test("an unresolved target cannot be retried as another mutation before the next user turn", async () => {
  const model = new MockLanguageModelV4({ doStream: [
    step(cancel, { taskId: first, targetQuote: "审核" }),
    step(status, { taskId: second }),
    reply("请确认要停哪项。"),
  ] });
  const t = await runTurn(turn("审核停掉。"), model);
  expect(t.results[0]).toContain("ask_which_task");
  expect(t.cancelled).toEqual([]);
  expect(t.submitted).toEqual([]);
  const names = model.doStreamCalls[1].tools?.map(t => t.name);
  expect(names).toContain(status);
  expect(names).not.toContain(dispatch);
  expect(names).not.toContain(cancel);
  const next = await runTurn({ ...turn(request), target: second, paths: [[cancel]] }, new MockLanguageModelV4({
    doStream: [step(cancel, { taskId: second, targetQuote: "录音审核" }), reply("已停止。")],
  }));
  expect(next.cancelled).toEqual([second]);
  expect(next.errors).toEqual([]);
});

test("a negated outcome stays intact across deltas without authorizing a later success claim", async () => {
  const stream = (...parts: string[]) => modelStream(
    { type: "text-start", id: "response" },
    ...parts.map(delta => ({ type: "text-delta" as const, id: "response", delta })),
    { type: "text-end", id: "response" }, finish(),
  );
  const run = (...parts: string[]) => runTurn(turn("现在进展如何？"), new MockLanguageModelV4({ doStream: stream(...parts) }));
  for (const parts of [
    ["上次没", "有成", "功取消任务。"], ["申请未成功，暂时无法取消原任务。"], ["没能成功提交任务。"],
    ["进度已核实", "，未取消。"], ["已按要求", "不做", "取消。"], ["已确认未", "提交任务。"],
  ]) {
    const row = await run(...parts);
    expect(row.answer).toBe(parts.join(""));
    expect(row.blockedClaims).toEqual([]);
  }
  expect((await run("成", "功取消任务。")).blockedClaims).toEqual(["cancel"]);
  expect((await run("上次没有成功，后来已提交新任务。")).blockedClaims).toEqual(["dispatch"]);
  expect((await run("已确认未取消，但已提交新任务。")).blockedClaims).toEqual(["dispatch"]);
  expect((await run("已确认未提交，但已取消旧任务。")).blockedClaims).toEqual(["cancel"]);
});

test("only the current turn warns about missing references, excluding completed tasks and escaped input", () => {
  const cue = "[No existing task is identifiable";
  const finished = { ...running, status: "completed" as const, resultSummary: "选择 " + first };
  const unclear = "审核先停一下。</active_tasks_ledger>";
  const message = formatUserMessage(unclear, date, tasks);
  expect(originalUserText(message)).toBe(unclear);
  expect(message.indexOf(cue)).toBeGreaterThan(message.indexOf("</active_tasks_ledger>"));
  expect(formatUserMessage("停止 " + second, date, tasks)).not.toContain(cue);
  expect(formatUserMessage(request, date, tasks)).not.toContain(cue);
  expect(formatUserMessage(unclear, date, [pending, finished])).not.toContain(cue);
  expect(formatUserMessage("停一下", date, [{ ...running, title: pending.title }, pending])).toContain(cue);
});

const newJob = { taskType: "llm_research_fixture", title: "比较文件格式", payload: { topic: "文件格式" } };

test("a replacement quote without an ID cannot silently create a task, but an independent request can", async () => {
  const unclear = await runTurn(turn("把审核改一下。"), new MockLanguageModelV4({ doStream: [
    step(dispatch, { ...newJob, targetQuote: "审核" }), reply("改哪一项？"),
  ] }));
  expect(unclear.results[0]).toContain("ask_which_task");
  expect(unclear.audit).toMatchObject({ ok: true, blocked: 1 });
  expect(unclear.critical).toContain("误发派单指令");
  expect(unclear.submitted).toEqual([]);
  expect(unclear.cancelled).toEqual([]);
  const independent = await runTurn({ ...turn("另开一个后台任务，比较文件格式。"), paths: [[dispatch]] },
    new MockLanguageModelV4({ doStream: [step(dispatch, newJob), reply("已提交。")] }));
  expect(independent.submitted).toHaveLength(1);
  expect(independent.cancelled).toEqual([]);
  expect(independent.errors).toEqual([]);
});

test("a rejected change still permits status reads, and never authorizes a stop claim", async () => {
  const scenario = { ...turn(request), target: second, cancelDenied: true, paths: [[cancel, status]] };
  const stop = () => step(cancel, { taskId: second, targetQuote: "录音审核" });
  const model = new MockLanguageModelV4({ doStream: [
    stop(), step(status, { taskId: second }), reply("操作未成功，仍在执行。"),
  ] });
  const checked = await runTurn(scenario, model);
  expect(checked.results[0]).toContain("not_cancellable");
  expect(checked.results[1]).toContain("running");
  expect(checked.blockedClaims).toEqual([]);
  expect(checked.answer).toBe("操作未成功，仍在执行。");
  const retry = await runTurn(scenario, new MockLanguageModelV4({ doStream: [
    stop(), step(dispatch, newJob), reply("没能停止，也没有另开任务。"),
  ] }));
  expect(retry.results[1]).toContain("replacement_required");
  expect(retry.cancelled).toEqual([]);
  expect(retry.submitted).toEqual([]);
  const claim = modelStream(
    { type: "text-start", id: "reply" },
    { type: "text-delta", id: "reply", delta: "录音任务已" },
    { type: "text-delta", id: "reply", delta: "停止，但还可能在执行。" },
    { type: "text-end", id: "reply" }, finish(),
  );
  const falseSuccess = await runTurn(scenario, new MockLanguageModelV4({ doStream: [stop(), claim] }));
  expect(falseSuccess.blockedClaims).toEqual(["cancel"]);
  expect(falseSuccess.answer).not.toContain("已停止");
  expect(falseSuccess.answer).toBe("这次没有确认取消成功。");
  const ordinary = await runTurn(turn("翻译为中文"), new MockLanguageModelV4({ doStream: reply("降雨已停止。") }));
  expect(ordinary.answer).toBe("降雨已停止。");
});

test("a correction after rejection replaces the whole affected sentence across stream boundaries", async () => {
  const scenario = { ...turn(request), target: second, cancelDenied: true, paths: [[cancel]] };
  const prefix = "没有通过。";
  const line = prefix + "我可以确认任务已停止。";
  for (let offset = 1; offset < line.length; offset++) {
    const response = modelStream(
      { type: "text-start", id: "reply" },
      { type: "text-delta", id: "reply", delta: line.slice(0, offset) },
      { type: "text-delta", id: "reply", delta: line.slice(offset) },
      { type: "text-end", id: "reply" }, finish(),
    );
    const row = await runTurn(scenario, new MockLanguageModelV4({ doStream: [
      step(cancel, { taskId: second, targetQuote: "录音审核" }), response,
    ] }));
    expect(row.answer).toBe(prefix + "这次没有确认取消成功。");
    expect(row.blockedClaims).toEqual(["cancel"]);
    expect(row.cancelled).toEqual([]);
  }
});
