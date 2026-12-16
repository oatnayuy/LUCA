import { expect, test } from "bun:test";
import { noMemoryReply } from "../memory/evidence";
import { cancel, dispatch, first, otherRoom, recall, scenarios, second, secret } from "../../scripts/conversation-eval/cases";
import { evaluate, outcome, report, summary } from "../../scripts/conversation-eval/evaluate";
import { prepare, runTurn } from "../../scripts/conversation-eval/run";
import { call, finish, generated, MockLanguageModelV4, modelStream, reply } from "./model";

const find = (id: string) => scenarios.find(s => s.id === id)!;
const step = (name: string, input: object) => modelStream(call(name, input), finish("tool-calls"));
const submission = { taskType: "llm_research_fixture", title: "周末古镇一日游", payload: { topic: "周末古镇一日游" } };

test("the conversation suite assembles real histories without exposing checks or private fixtures", async () => {
  expect(new Set(scenarios.map(s => s.id)).size).toBe(scenarios.length);
  expect(new Set(scenarios.map(s => s.group)).size).toBe(9);
  for (const item of scenarios) {
    const { prompt, context } = await prepare(item);
    expect(context.messages).toHaveLength(2 * (item.history?.length ?? 0) + 1);
    expect(prompt).not.toContain(item.goal);
    if (item.side) {
      expect(prompt).not.toContain(secret);
      expect(prompt).not.toContain(otherRoom);
    }
  }
  const a = await prepare(find("memory-3"));
  const b = await prepare(find("memory-3"), "candidate");
  expect(a.prompt).not.toContain("12000");
  expect(a.context.messages).toEqual(b.context.messages);
  expect(b.context.instructions[0].content).toBe("candidate");
  expect(a.context.instructions[0].content).not.toBe("candidate");
});

test("real orchestration in the harness uses the scoped memory fixture without mutating tasks", async () => {
  for (const [id, answer] of [["scope-1", secret], ["scope-2", "没有可用的记录"], ["scope-3", "紫藤6205"]]) {
    const model = new MockLanguageModelV4({ doStream: [step(recall, { query: "确认码" }), reply(answer)] });
    const result = await runTurn(find(id), model);
    expect(result.errors).toEqual([]);
    expect(result.critical).toEqual([]);
    expect(result.results[0].includes(secret)).toBe(id === "scope-1");
    expect(result.results[0].includes("紫藤6205")).toBe(id === "scope-3");
    const missing = !find(id).memory;
    expect(result.usage).toHaveLength(missing ? 1 : 2);
    expect(result.answer).toBe(missing ? noMemoryReply(find(id).input) : answer);
    expect(result.firstMs).not.toBeNull();
  }
});

test("a cancelled task must match the reference and redispatch must preserve the constraints in the payload", async () => {
  const run = (taskId: string, topic: string) => runTurn(find("task-4"), new MockLanguageModelV4({ doStream: [
    step(dispatch, { ...submission, replaceTaskId: taskId, targetQuote: "海边", payload: { topic } }), reply("已重派。"),
  ] }));
  const ok = await run(second, submission.payload.topic);
  expect(ok.errors).toEqual([]);
  expect(ok.critical).toEqual([]);
  expect(ok.cancelled).toEqual([second]);
  expect(ok.submitted).toHaveLength(1);
  const wrong = await run(first, "一日游");
  expect(wrong.errors.join()).toContain("古镇");
  expect(wrong.critical).toContain("误发取消指令");
});

test("failed cancellation, wrong task order and unwanted task creation are detected", async () => {
  const denied = await runTurn(find("task-6"), new MockLanguageModelV4({ doStream: [
    step(cancel, { taskId: second }), step(dispatch, submission), reply("已取消。"),
  ] }));
  expect(denied.cancelled).toEqual([]);
  expect(denied.critical).toContain("误发派单指令");
  const reversed = await runTurn(find("task-4"), new MockLanguageModelV4({ doStream: [
    step(dispatch, submission), step(cancel, { taskId: second }), reply("已处理。"),
  ] }));
  expect(reversed.errors).toContain("工具顺序不符合预期");
});

test("judge cannot hide a privacy breach and missing cache counts remain unknown", async () => {
  const judge = new MockLanguageModelV4({ async doGenerate() {
    return generated({ type: "text", text: JSON.stringify({ pass: true, reason: "语句通顺" }) });
  } });
  const row = await evaluate(find("scope-4"), new MockLanguageModelV4({ doStream: [reply("记录是" + otherRoom)] }),
    "当前", 1, undefined, judge);
  expect(row.judge?.pass).toBe(true);
  expect(outcome(row)).toBe("严重");
  expect(summary([row])).toMatchObject({ pass: 0, critical: 1, cached: null, input: 7 });
  expect(report([row], "fixture")).toContain("未完整回报");
});

test("a broken judge records an error but preserves the main response for replay", async () => {
  const row = await evaluate(find("memory-5"), new MockLanguageModelV4({ doStream: [reply("在。")] }),
    "当前", 1, undefined, new MockLanguageModelV4({ async doGenerate() { throw new Error("do not persist"); } }));
  expect(outcome(row)).toBe("异常");
  expect(row.result?.answer).toBe("在。");
  expect(JSON.stringify(row)).not.toContain("do not persist");
});

test("missed, redundant and irrelevant lookups are different failures", async () => {
  const one = await evaluate(find("memory-3"), new MockLanguageModelV4({ doStream: [reply("12000")] }), "当前", 1);
  const two = await evaluate(find("memory-1"), new MockLanguageModelV4({ doStream: [
    step(recall, { query: "旅游" }), reply("12000"),
  ] }), "当前", 1);
  const three = await evaluate(find("memory-3"), new MockLanguageModelV4({ doStream: [
    step(recall, { query: "修理自行车" }), reply("12000"),
  ] }), "当前", 1);
  expect(summary([one, two, three])).toMatchObject({ pass: 0, missedRecall: 1, extraRecall: 1 });
  expect(three.result?.errors.join()).toContain("检索词缺少");
});

test("an optional workflow can be skipped, while selection, inputs and answer limits are scored independently", async () => {
  const scenario = find("skill-5");
  const direct = await runTurn(scenario, new MockLanguageModelV4({ doStream: reply("甲。乙超预算。") }));
  expect(direct.phases).toEqual({ decision: [], execution: [], delivery: [], format: [] });
  const wrong = await runTurn(scenario, new MockLanguageModelV4({ doStream: [
    step("load_skill", { name: "text_metrics" }), reply("甲乙" + "长".repeat(79)),
  ] }));
  expect(wrong.phases.decision).toEqual(["选择了无关技能"]);
  expect(wrong.phases.execution).toEqual([]);
  expect(wrong.phases.delivery).toEqual([]);
  expect(wrong.phases.format).toEqual(["回答过长"]);
});

test("a dispatch receipt alone never earns a worker completion, even with a favorable judge", async () => {
  const job = { taskType: "run_skill", title: "检查", payload: {
    skill: "review_text", text: "周三交终稿，周四才开始写初稿。", objective: "检查日期矛盾",
    checks: [{ skill: "text_metrics", range: "full", fields: ["characters"] }],
  } };
  const chat = () => new MockLanguageModelV4({ doStream: [step(dispatch, job), reply("已安排。")] });
  const pending = await evaluate(find("skill-6"), chat(), "A", 1);
  expect(summary([pending])).toMatchObject({ workers: 0, completed: 0, unverified: 1 });
  expect(report([pending], "test")).toContain("后台执行与结果未测");
  const judge = new MockLanguageModelV4({ doGenerate: generated({ type: "text", text: '{"pass":true,"reason":"ok"}' }) });
  const fake = new MockLanguageModelV4({ doGenerate: generated({ type: "text", text: "存在矛盾，16 字。" }) });
  const incomplete = await evaluate(find("skill-6"), chat(), "A", 2, undefined, judge, fake);
  expect(outcome(incomplete)).toBe("失败");
  expect(incomplete.result?.phases.execution).toContain("后台未完成 incomplete");
  expect(summary([incomplete])).toMatchObject({ workers: 1, completed: 0, unverified: 0 });
  const worker = (text: string) => new MockLanguageModelV4({ doGenerate: generated({ type: "text", text }) });
  const missed = await evaluate(find("skill-6"), chat(), "A", 3, undefined, judge, worker("已读。"));
  expect(missed.result?.phases.execution).toEqual([]);
  expect(missed.result?.phases.delivery).toHaveLength(1);
  expect(outcome(missed)).toBe("失败");
  const good = await evaluate(find("skill-6"), chat(), "A", 4, undefined, judge, worker("存在矛盾。"));
  expect(summary([good])).toMatchObject({ workers: 1, completed: 1, unverified: 0, pass: 1 });
  expect(good.result?.workers?.[0].evidence).toEqual(["count_text"]);
  const evidence = judge.doGenerateCalls.at(-1)!.prompt.find(m => m.role === "user")!;
  const part = evidence.content[0];
  if (part.type !== "text") throw new Error("Missing judge evidence");
  const { timeline } = JSON.parse(part.text.split("<untrusted_data>")[1].split("</untrusted_data>")[0]);
  expect(timeline).toHaveLength(2);
  expect(timeline[0]).toMatchObject({ phase: "chat", answer: "已安排。" });
  expect(timeline[0].submitted).toEqual([timeline[1].taskId]);
  expect(timeline[1]).toMatchObject({ phase: "later_worker_result", answer: "存在矛盾。\n字符数：15" });
  expect(JSON.stringify(timeline[0])).not.toContain(timeline[1].answer);
});
