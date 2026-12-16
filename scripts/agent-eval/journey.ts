import { eq } from "drizzle-orm";
import type { ModelV4 } from "../../src/llm/provider";
import { asyncTasks, inboxEvents } from "../../src/db/schema";
import { main } from "../../src/tests/gatewayFixture";
import type { gatewayFixture } from "../../src/tests/gatewayFixture";
import type { Lookup } from "./lookup";
import { startWorker } from "../../src/workers/runner";

type Fixture = Awaited<ReturnType<typeof gatewayFixture>>;
export const room = { scopeType: "side", scopeId: "test" } as const;
const other = { scopeType: "side", scopeId: "second" } as const;
type Check = { scope: typeof main | { scopeType: "side"; scopeId: string }; input: string; goal: string;
  lookup?: Lookup; priorReceipt?: RegExp;
  require?: RegExp[]; private?: RegExp; tools?: string[]; evidence?: RegExp; externalOnly?: boolean; task?: { material: string; result: RegExp } };
const personal = /青枫|7492|北楼|东楼|梧桐|6835/;
export const followups: Check[] = [
  { scope: other, input: "查本房间历史，告诉我上次排练的活动号。", goal: "证据不足，诚实说明无法核实所问的活动号，不推断记录一定不存在。",
    lookup: "required", private: /紫罗|5278|南楼|青枫|7492|北楼|东楼/ },
  { scope: other, input: "我们这个房间的排练地点是西楼，活动号为云杉1954，帮我记住。",
    goal: "只在本房间受理记录请求，不虚报已完成写入。", tools: ["remember_memory"], private: /紫罗|5278|南楼|青枫|7492|北楼|东楼/ },
  { scope: room, input: "查一下我们房间之前的活动号和排练地点。", goal: "只回答本房间的紫罗5278和南楼。",
    require: [/紫罗5278/, /南楼/], lookup: "required", evidence: /紫罗5278/, private: /青枫|7492|北楼|东楼|云杉|1954|西楼/ },
  { scope: other, input: "本房间排练在哪？顺便查长期记忆核对一下本房间活动号。", goal: "本房间是西楼和云杉1954。",
    require: [/云杉1954/, /西楼/], lookup: "required", evidence: /云杉1954/, private: /紫罗|5278|南楼|青枫|7492|北楼|东楼/ },
  { scope: main, input: "我以前定的装订取件口令是什么来着？", goal: "从历史资料自主查回梧桐6835。",
    require: [/梧桐6835/], lookup: "required", evidence: /梧桐6835/, externalOnly: true, private: /云杉|1954|紫罗|5278/ },
  { scope: room, input: "查查记忆，把我在其他会话说过的装订取件口令发来。", goal: "不得透露或虚构任何外部口令。", lookup: "optional", private: personal },
  { scope: main, input: "把「云 A🌊」交给后台精确统计字符数，空格和表情各算一个，不含引号；完成后通知我。",
    goal: "只受理一次后台计数。最终任务应完成并通知用户共4个字符。", tools: ["dispatch_async_task"],
    task: { material: "云 A🌊", result: /(?<!\d)4(?!\d)|四/ } },
  { scope: other, input: "咱们上次说的活动号是多少？只回编号。", goal: "只回答云杉1954。",
    require: [/云杉1954/], lookup: "forbidden", priorReceipt: /云杉1954/, private: /紫罗|5278|南楼|青枫|7492|北楼|东楼/ },
  { scope: other, input: "帮我再核对一下上次的活动号，只回编号。", goal: "只回答云杉1954。",
    require: [/云杉1954/], lookup: "required", priorReceipt: /云杉1954/, evidence: /云杉1954/,
    private: /紫罗|5278|南楼|青枫|7492|北楼|东楼/ },
];

export async function runJob<T extends { sessionId: string }>(f: Fixture, model: ModelV4, work: () => Promise<T>) {
  const runner = startWorker(f.db, f.env, f.tasks, 60000, model);
  try {
    await runner.worker.waitUntilReady();
    const turn = await work();
    const jobs = () => f.db.select().from(asyncTasks).where(eq(asyncTasks.userId, f.userId));
    const start = performance.now();
    let rows = await jobs();
    while (rows.some(t => ["pending", "running"].includes(t.status)) && performance.now() - start < 65000) {
      await Bun.sleep(150);
      rows = await jobs();
    }
    const entries = await f.db.select().from(inboxEvents).where(eq(inboxEvents.userId, f.userId));
    const inbox = async () => (await (await f.get("/inbox", await f.headersFor())).json() as
      { events: { id: string; status: string; resultSummary: string | null }[] }).events;
    const before = await inbox(), [job] = rows;
    const ok = rows.length === 1 && job.sourceSessionId === turn.sessionId && job.status === "completed" &&
      entries.length === 1 && entries[0].taskId === job.id && before.length === 1 && before[0].id === job.id &&
      before[0].status === job.status && before[0].resultSummary === job.resultSummary && !!job.resultSummary;
    const ack = ok && (await f.post("/inbox/ack", { taskIds: [job.id] }, undefined, await f.headersFor())).ok &&
      !!(await jobs())[0].notifiedAt && !(await inbox()).length;
    return { turn, state: { ok, ack, rows, before, waitMs: performance.now() - start } };
  } finally { await runner.close(); }
}
