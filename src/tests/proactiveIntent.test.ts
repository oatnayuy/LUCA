import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { discoveryTurns, followUps, messages, sessions } from "../db/schema";
import { parseProactiveConfig } from "../proactive/config";
import { runDiscovery } from "../proactive/discoveryWorker";
import { runFollowUp } from "../proactive/run";
import { scheduleTools } from "../proactive/schedule";
import { gatewayFixture } from "./gatewayFixture";
import { generated, MockLanguageModelV4 } from "./model";

const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
const renewed = "别再提醒我浇花了。想了想，还是请你周六提醒我浇花。";
const separate = "提醒我交稿，同时提醒我换滤芯。取消交稿的提醒。";
const change = "提醒我订餐。取消这个提醒。改成明早提醒我寄票。";

// Fixed tool proposals exercise the server's boundary, not model accuracy.
const requests: [string, string, string, boolean, string?][] = [
  ["polite with time", "麻烦你后天晚上八点提醒我取样。", "取样", true],
  ["polite question", "Could you please remind me to water the fern?", "water the fern", true],
  ["reminder noun", "请在周五给我发个提醒，让我去备份文件。", "备份文件", true],
  ["renewed", renewed, "浇花", true],
  ["renewed, partial quote", renewed, "浇花", true, "提醒我浇花"],
  ["other request survives", separate, "换滤芯", true, "提醒我换滤芯"],
  ["replacement", change, "寄票", true],
  ["request to cancel a booking", "提醒我取消餐厅预约。", "取消餐厅预约", true],
  ["English request to cancel", "Remind me to cancel my subscription.", "cancel my subscription", true],
  ["a different denied goal", "提醒我寄明信片，别提醒我取票。", "寄明信片", true],
  ["later explicit grant after reversed decision", "Remind me to call Jon. On second thought, cancel that. Please remind me to call Jon.", "call Jon", true],
  ["calendar prefix", "Tomorrow, please remind me to pack lunch.", "pack lunch", true],
];

for (const [name, text, objective, wanted, requestQuote = text] of requests) {
  test("turn authorization: " + name, async () => {
    const f = await gatewayFixture(new MockLanguageModelV4());
    const { db, userId, env: { REDIS_PREFIX: prefix } } = f;
    try {
      const [s] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
      const tools = scheduleTools(db, prefix, parseProactiveConfig(), s, crypto.randomUUID(), text, fn => db.transaction(fn));
      const execute = tools.schedule_follow_up.execute!;
      const invoke = () => execute({ requestQuote, objective, dueAt: day + "T10:00:00Z", direct: true },
        { messages: [], toolCallId: crypto.randomUUID(), context: {} });
      expect(await invoke()).toMatchObject({ status: wanted ? "scheduled" : "clarify" });
      expect(await invoke()).toMatchObject({ status: wanted ? "already_scheduled_this_turn" : "clarify" });
      const saved = await db.select().from(followUps).where(eq(followUps.sessionId, s.id));
      expect(saved.map(r => r.objective)).toEqual(wanted ? [objective] : []);
    } finally { await f.close(); }
  });
}

const issue = "蓝桥预算还没定";
const discoveryCases: [string, string, boolean, string?][] = [
  ["plain unresolved issue", issue + "。", true],
  ["unrelated explicit reminder", issue + "。明天提醒我寄票。", true],
  ["other reminder is withdrawn", issue + "。取消订咖啡的提醒。", true],
  ["a noun is not a command", "蓝桥预算的提醒功能还没定。", true, "蓝桥预算的提醒功能还没定"],
  ["statement using a similar word", "蓝桥预算说明还没定。", true, "蓝桥预算说明还没定"],
];
for (const [name, text, wanted, quote = issue] of discoveryCases) {
  test("discovery authorization: " + name, async () => {
    const f = await gatewayFixture(new MockLanguageModelV4());
    const { db, userId, env: { REDIS_PREFIX: prefix } } = f;
    try {
      const config = parseProactiveConfig(JSON.stringify({
        discovery: { policy: "Review unfinished decisions", mode: "current", tools: [], batchSize: 1 },
      }));
      const [{ id: sessionId }] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
      const [m] = await db.insert(messages).values({ sessionId, role: "user", status: "done", content: text }).returning();
      await db.insert(discoveryTurns).values({ namespace: prefix, messageId: m.id, sessionId });
      const proposal = { turn: 1, operation: "schedule", stance: "open", followUpRef: null, quote, basis: quote,
        matter: { subject: "蓝桥", aspect: "预算" }, objective: "核对蓝桥预算", reviewDate: day, reviewTime: null };
      const model = new MockLanguageModelV4({ doGenerate: [generated({
        type: "text", text: JSON.stringify({ changes: [proposal] }),
      })] });
      const result = await runDiscovery({ db, prefix, config, model,
        memory: { async getSnapshot() { return ""; }, async recall() { return ""; } } }, sessionId);
      expect(result?.batch).toEqual([m.id]);
      const saved = await db.select().from(followUps).where(eq(followUps.sessionId, sessionId));
      expect(saved.map(r => r.source)).toEqual(wanted ? ["discovered"] : []);
    } finally { await f.close(); }
  });
}

// No language classifier here. The caller supplies the action, identity and evidence.
const due = day + "T10:00:00.000Z";
const expired = new Date(0).toISOString();
const reminder = (requestQuote: string, objective: string, dueAt = due) =>
  ({ requestQuote, objective, dueAt, direct: true });

async function withSession(check: (ctx: Awaited<ReturnType<typeof sessionFixture>>) => Promise<void>) {
  const ctx = await sessionFixture();
  try { await check(ctx); } finally { await ctx.close(); }
}

async function sessionFixture() {
  const f = await gatewayFixture(new MockLanguageModelV4());
  const { db, redis, userId, env: { REDIS_PREFIX: prefix } } = f;
  const config = parseProactiveConfig(JSON.stringify({
    discovery: { policy: "Review unfinished decisions", mode: "current", tools: [], batchSize: 1 },
  }));
  const [session] = await db.insert(sessions).values({ userId, scopeType: "main", scopeId: "default" }).returning();
  const sessionId = session.id;
  const memory = { async getSnapshot() { return ""; }, async recall() { return ""; } };
  const rows = () => db.select().from(followUps).where(eq(followUps.sessionId, sessionId));
  async function turn(content: string, failCommit = false) {
    const [m] = await db.insert(messages).values({ sessionId, role: "user", status: "done", content }).returning();
    const tools = scheduleTools(db, prefix, config, session, m.id, content, fn => db.transaction(async tx => {
      const result = await fn(tx);
      if (failCommit) throw Error("interrupted before commit");
      return result;
    }));
    const invoke = (name: string, input: object) => tools[name].execute!(input, {
      messages: [], toolCallId: crypto.randomUUID(), context: {},
    });
    return {
      id: m.id,
      list: () => invoke("list_follow_ups", {}),
      move: (id: string, revision: number, dueAt: string, requestQuote = content) =>
        invoke("reschedule_follow_up", { id, revision, dueAt, requestQuote }),
      schedule: (args: ReturnType<typeof reminder>) => invoke("schedule_follow_up", args),
      cancel: (id: string) => invoke("cancel_follow_up", { id, requestQuote: content }),
    };
  }
  async function scan(messageId: string, ...changes: object[]) {
    await db.insert(discoveryTurns).values({ namespace: prefix, messageId, sessionId });
    const model = new MockLanguageModelV4({ doGenerate: [generated({
      type: "text", text: JSON.stringify({ changes }),
    })] });
    const result = await runDiscovery({ db, prefix, config, model, memory }, sessionId);
    expect(result?.batch).toEqual([messageId]);
    const [input] = await db.select().from(discoveryTurns).where(eq(discoveryTurns.messageId, messageId));
    expect(input.processedAt).not.toBeNull();
    return result!.proposals;
  }
  const wake = (item: typeof followUps.$inferSelect) => runFollowUp({
    db, redis, prefix, config, dispatch: f.tasks.dispatch, model: new MockLanguageModelV4(), memory, now: () => item.nextAt,
  }, item.id, item.revision);
  return { rows, turn, scan, wake, close: f.close };
}

test("refuse partial authorizations and stale list cancellation", () => withSession(async ({ turn, rows }) => {
  for (const text of ["不要提醒我买菜", "请翻译「提醒我买菜」", "不要提醒我买菜。"]) {
    expect(await (await turn(text)).schedule(reminder("提醒我买菜", "买菜"))).toEqual({ status: "clarify" });
  }
  const ask = "明天提醒我买菜";
  await (await turn(ask)).schedule(reminder(ask, "买菜"));
  const [item] = await rows();
  const old = await turn("取消买菜提醒"), edit = await turn("改到十一点");
  await old.list(); await edit.list();
  await edit.move(item.id, 0, day + "T11:00:00Z");
  expect(await old.cancel(item.id)).toEqual({ status: "not_changed" });
  expect(await rows()).toMatchObject([{ state: "ready", revision: 1 }]);
}));

test("a failed commit after a move leaves the original version deliverable", () => withSession(async ({ rows, turn, wake }) => {
  const text = "明天提醒我寄还样品";
  await (await turn(text)).schedule(reminder(text, "寄还样品"));
  const [old] = await rows();
  const edit = await turn("改成下午三点", true);
  await edit.list();
  await expect(async () => await edit.move(old.id, old.revision, day + "T15:00:00Z")).toThrow("interrupted before commit");
  expect(await rows()).toEqual([old]);
  expect(await wake(old)).toBe("notify");
  expect(await wake(old)).toBe("stale");
}));

test("one reminder move wins across concurrent turns, stale jobs and identical retries cannot advance it",
  () => withSession(async ({ rows, turn, wake }) => {
    const text = "请提醒我交还门卡";
    await (await turn(text)).schedule(reminder(text, "交还门卡"));
    const [old] = await rows();
    const a = await turn("改到十一点"), b = await turn("改到十二点");
    const t1 = day + "T11:00:00Z", t2 = day + "T12:00:00Z";
    expect(await a.move(old.id, 0, t1)).toEqual({ status: "clarify" });
    await Promise.all([a.list(), b.list()]);
    expect(await a.move(old.id, 0, t1, "其他内容")).toEqual({ status: "clarify" });
    expect(await a.move(old.id, 0, expired)).toEqual({ status: "clarify" });
    expect(await rows()).toEqual([old]);
    const results = await Promise.all([a.move(old.id, 0, t1), b.move(old.id, 0, t2)]);
    const [now] = await rows();
    const target = now.dueAt.valueOf() === Date.parse(t1) ? t1 : t2;
    expect(now).toMatchObject({ id: old.id, key: old.key, revision: 1,
      dueAt: new Date(target), nextAt: new Date(target), objective: old.objective });
    expect(results[target === t1 ? 0 : 1]).toMatchObject({ status: "rescheduled", id: old.id, revision: 1 });
    expect(results[target === t1 ? 1 : 0]).toEqual({ status: "not_changed" });
    await a.list();
    expect(await a.move(old.id, 1, t1)).toEqual({ status: "clarify" });
    expect(await b.move(old.id, 0, t2)).toEqual({ status: "not_changed" });
    expect(await b.cancel(old.id)).toEqual({ status: "change_only" });
    const retry = await turn("时间照旧");
    await retry.list();
    expect(await retry.move(old.id, 1, target)).toEqual({ status: "not_changed" });
    expect(await wake({ ...old, nextAt: now.nextAt })).toBe("stale");
    expect(await rows()).toEqual([now]);
    expect(await wake(now)).toBe("notify");
    expect(await wake(now)).toBe("stale");
  }));

for (const [label, text, invalid, valid] of [
  ["missing clause", "周五提醒我打印车票。", reminder("提醒我打印机票", "打印车票"), reminder("提醒我打印车票", "打印车票")],
  ["past deadline", "周五提醒我打印车票。", reminder("周五提醒我打印车票。", "打印车票", expired),
    reminder("周五提醒我打印车票。", "打印车票")],
] as const) {
  test("schedule retries: " + label, () => withSession(async ({ rows, turn }) => {
    const t = await turn(text);
    for (let i = 0; i < 2; i++) expect(await t.schedule(invalid)).toEqual({ status: "clarify" });
    expect(await rows()).toEqual([]);
    expect(await t.schedule(valid)).toMatchObject({ status: "scheduled" });
    expect(await t.schedule(valid)).toEqual({ status: "already_scheduled_this_turn" });
    expect(await rows()).toMatchObject([{ objective: valid.objective, evidence: valid.requestQuote, dueAt: new Date(due) }]);
  }));
}

for (const [label, old, current, wrong] of [
  ["previous turn quote", "订餐", "寄票", reminder("提醒我订餐", "订餐")],
  ["joined clauses", "取票", "寄明信片", reminder("提醒我寄明信片取票", "取票")],
  ["expired rewrite", "订餐", "寄票", reminder("提醒我寄票", "处理订餐", expired)],
] as const) {
  test("a rejected edit cannot mutate another reminder: " + label, () => withSession(async ({ rows, turn }) => {
    const prior = await turn("提醒我" + old);
    expect(await prior.schedule(reminder("提醒我" + old, old))).toMatchObject({ status: "scheduled" });
    const quote = "提醒我" + current;
    const t = await turn(quote + "。另一项是" + old + "。");
    const valid = reminder(quote, current);
    expect(await t.schedule(valid)).toMatchObject({ status: "scheduled" });
    const before = await rows();
    expect(before.map(r => r.objective).sort()).toEqual([old, current].sort());
    for (let i = 0; i < 2; i++) expect(await t.schedule(wrong)).toEqual({ status: "clarify" });
    expect(await t.schedule(valid)).toEqual({ status: "already_scheduled_this_turn" });
    expect(new Map((await rows()).map(r => [r.id, r]))).toEqual(new Map(before.map(r => [r.id, r])));
  }));
}

for (const [label, old, current, nextDue, concurrent] of [
  ["replacement", "订餐", "寄票", due, false],
  ["one of two siblings", "交稿", "换滤芯", due, true],
  ["changed time and body", "修车", "取药", day + "T12:00:00.000Z", false],
] as const) {
  test("targeted cancellation: " + label, () => withSession(async ({ rows, turn, wake }) => {
    const initial = "提醒我" + old, replacement = "提醒我" + current;
    const t = await turn(concurrent ? initial + "，同时" + replacement : initial);
    const original = reminder(initial, old);
    expect(await t.schedule(original)).toMatchObject({ status: "scheduled" });
    const [item] = await rows();
    const next = reminder(replacement, current, nextDue);
    if (concurrent) expect(await t.schedule(next)).toMatchObject({ status: "scheduled" });
    const revoke = await turn("取消" + old + "的提醒");
    await revoke.list();
    expect(await revoke.cancel(item.id)).toMatchObject({ status: "cancelled" });
    expect(await revoke.cancel(item.id)).toMatchObject({ status: "not_found" });
    const later = concurrent ? t : await turn(replacement);
    if (!concurrent) expect(await later.schedule(next)).toMatchObject({ status: "scheduled" });
    expect(await t.schedule(original)).toEqual({ status: "already_scheduled_this_turn" });
    expect(await later.schedule(next)).toEqual({ status: "already_scheduled_this_turn" });
    const items = await rows();
    expect(items).toHaveLength(2);
    expect(items.find(r => r.id === item.id)).toMatchObject({ state: "closed", objective: old });
    const live = items.filter(r => r.state === "ready");
    expect(live).toMatchObject([{ objective: current, evidence: replacement, dueAt: new Date(nextDue) }]);
    expect(await wake(item)).toBe("stale");
    expect(await wake(live[0])).toBe("notify");
    expect(await wake(live[0])).toBe("stale");
  }));
}

const open = {
  turn: 1, operation: "schedule", stance: "open", followUpRef: null, quote: issue, basis: "还没定",
  matter: { subject: "蓝桥", aspect: "预算" }, objective: "核对蓝桥预算", reviewDate: day, reviewTime: null,
};
const sibling = { ...open, quote: "蓝桥场地还没定", matter: { ...open.matter, aspect: "场地" }, objective: "核对蓝桥场地" };

test("discovery keeps the explicit owner and admits an independent matter", () => withSession(async ({ turn, scan, rows }) => {
  const request = "提醒我核对蓝桥预算";
  const t = await turn(issue + "。" + request + "。" + sibling.quote + "。");
  expect(await t.schedule(reminder(request, open.objective))).toMatchObject({ status: "scheduled" });
  const [item] = await rows();
  const proposals = await scan(t.id, open, sibling);
  expect(proposals.map(p => p.objective)).toEqual([sibling.objective]);
  const items = await rows();
  expect(items.filter(r => r.source === "user")).toEqual([item]);
  expect(items.filter(r => r.source === "discovered")).toMatchObject([{ objective: sibling.objective }]);
}));

test("discovery commits a referenced withdrawal without touching its sibling", () => withSession(async ({ turn, scan, rows, wake }) => {
  const seed = await turn(issue + "。" + sibling.quote + "。");
  expect(await scan(seed.id, open, sibling)).toHaveLength(2);
  const items = await rows();
  expect(items).toHaveLength(2);
  const budget = items.find(r => r.objective === open.objective)!;
  const venue = items.find(r => r.objective === sibling.objective)!;
  const quote = "蓝桥预算不用提醒了";
  const t = await turn(quote + "。");
  expect(await scan(t.id, { ...open, quote, basis: "不用提醒", operation: "close", stance: "withdrawn",
    followUpRef: "fu_1", reviewDate: null })).toMatchObject([{ id: budget.id, operation: "close" }]);
  const saved = await rows();
  expect(saved).toHaveLength(2);
  expect(saved.find(r => r.id === budget.id)).toMatchObject({ state: "closed", revision: budget.revision + 1 });
  expect(saved.find(r => r.id === venue.id)).toEqual(venue);
  expect(await wake(budget)).toBe("stale");
}));

test("failed scheduling cannot supply a missing discovery reference", () => withSession(async ({ turn, scan, rows }) => {
  const quote = "核对蓝桥预算";
  const t = await turn("别提醒我" + quote + "。");
  expect(await t.schedule(reminder(quote, open.objective, expired))).toEqual({ status: "clarify" });
  expect(await rows()).toEqual([]);
  // This rejects an unknown reference, not an inferred user prohibition.
  expect(await scan(t.id, { ...open, quote, basis: quote, followUpRef: "fu_1" })).toEqual([]);
  expect(await rows()).toEqual([]);
}));

test("a candidate validated after delivery cannot recreate the explicit turn", () => withSession(async ({ turn, scan, rows, wake }) => {
  const quote = "核对蓝桥预算", request = "明天提醒我" + quote;
  const t = await turn(request);
  expect(await t.schedule(reminder(request, open.objective))).toMatchObject({ status: "scheduled" });
  const [item] = await rows();
  expect(await wake(item)).toBe("notify");
  expect(await scan(t.id, { ...open, quote, basis: quote })).toMatchObject([{ messageId: t.id }]);
  expect(await rows()).toMatchObject([{ id: item.id, source: "user", state: "closed" }]);
  expect(await wake(item)).toBe("stale");
}));

test("a withdrawn stance cannot schedule, but a new open batch can", () => withSession(async ({ turn, scan, rows }) => {
  const t = await turn(issue + "。先不要跟进了。");
  expect(await scan(t.id, { ...open, stance: "withdrawn" })).toEqual([]);
  expect(await rows()).toEqual([]);
  const next = await turn(issue + "。");
  expect(await scan(next.id, open)).toHaveLength(1);
  expect(await rows()).toMatchObject([{ source: "discovered", matter: { intentId: next.id } }]);
}));
