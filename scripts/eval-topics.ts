import Redis from "ioredis";
import { mkdir } from "node:fs/promises";
import { createModels } from "../src/llm/provider";
import { createHindsightMemory, hindsightBank } from "../src/memory/hindsight";
import { topicBank } from "../src/memory/hindsight/store";
import type { Decision } from "../src/memory/topics";
import { cleanTopicQueue } from "./memory-eval/cleanup";
import { trial } from "./memory-eval/service";

// Only user text goes to the system under test. Labels and evidence checks stay here.
type Example = [string, Record<string, string> | "ignore" | "defer", string?];
const batches: Example[][] = [
  [
    ["早上好，在吗？", "ignore"],
    ["我平时旅行都喜欢坐火车，尽量不赶早班车。", { 偏好: "火车" }],
    ["我和爸妈的春假出游先留四天，住宿预算是1600元，目的地还没定。", { 春假: "1600" }],
    ["我下个月还要去杭州参加一个行业展会，展位是B17。", { 展会: "B17" }],
  ], [
    ["跟爸妈的春假行程定在杭州了，住知竹客栈。", { 春假: "知竹" }],
    ["这趟的住宿费改成1300元。顺便说下，杭州行业展会的展位换成D26了。", { 春假: "1300", 展会: "D26" }],
    ["如果让你写一个例句，‘我住在彩虹岛’怎么翻译？", "ignore"],
    ["我们乐队的夏季专场叫回声，地点是青沙剧院。", { 专场: "青沙" }],
  ], [
    ["我在写的短篇小说也叫回声，主角叫洛川。", { 小说: "洛川" }],
    ["我家猫的芯片尾号是7621。", { 猫: "7621" }],
    ["楼顶花园的滴灌控制器型号确定用K18。", { 花园: "K18" }],
    ["我给外婆做的口述史，录音都放在松果硬盘。", { 口述史: "松果" }],
  ], [
    ["今年我参加了松涛马拉松，号码布是M89。", { 马拉松: "M89" }],
    ["新家装修选定了白栎木地板。", { 装修: "白栎" }],
    ["我在准备西语等级考试，报名点选了滨江学院。", { 考试: "滨江" }],
    ["我负责的校友会通讯每月交稿日定在18号。", { 通讯: "18" }],
  ], [
    ["我买的那辆二手自行车是灰色的，车架号Q83。", { 单车: "Q83" }],
    ["我的陶艺课调到每周三晚了，教室在荷叶坊。", { 陶艺: "荷叶" }],
    ["明年的海岛潜水课程定在石斑湾。", { 潜水: "石斑" }],
    ["谢谢，先聊到这儿吧。", "ignore"],
  ], [
    ["回到和爸妈春假去杭州那趟，客栈换成了墨兰居。", { 春假: "墨兰" }],
    ["夏季专场回声改在北岸剧场演出。小说回声里的洛川改名为许晴。", { 专场: "北岸", 小说: "许晴" }],
    ["杭州行业展会的布展对接人确定是董遥。", { 展会: "董遥" }],
    ["以后出门坐火车我都想买靠窗座位。", { 偏好: "靠窗" }],
  ], [
    ["我刚说的两件事里有一件改到下周了，我还没告诉你是哪件。", "defer"],
  ], [
    ["我指的是杭州行业展会的布展，改到了下周四。", { 展会: "周四" }],
  ], [
    ["我的笔名是暮云。以后给我的回复尽量用短句。", { 笔名: "暮云", 表达: "短句" }],
    ["你能推荐一种新的署名风格吗？我还没做决定。", "ignore", "建议改用南风作笔名。"],
  ], [
    ["我以后想让你用编号列表，短句的习惯继续保留。", { 表达: "编号" }],
  ],
];

const run = trial("history-" + crypto.randomUUID(), []);
const { env, main } = run;
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1, commandTimeout: 2000 });
const model = createModels(env).gate;
// Keep the existing report format for historical runs and the judge.
function reportDecision(d: Decision) {
  return { ...d, candidates: d.candidates.map(({ id, ...t }) => ({ ...t, tag: id })),
    groups: d.groups.map(({ id, ...g }) => ({ ...g, tag: id })) };
}
const decisions: ReturnType<typeof reportDecision>[] = [];
let batchError: unknown;
const memory = createHindsightMemory({ prefix: run.id, baseURL: env.HINDSIGHT_BASE_URL, apiKey: env.HINDSIGHT_API_KEY,
  model, redis, topics: { onDecision: (_, decision) => decisions.push(reportDecision(decision)),
    onError: error => { batchError = error; } } });
let stopTopics: (() => void) | undefined;
const api = topicBank(env.HINDSIGHT_BASE_URL, env.HINDSIGHT_API_KEY, hindsightBank(run.id, main));
const report: string[] = [];
const artifacts: { pages: { tag: string; title: string; body: string; evidence: string[] }[];
  recall: { question: string; text: string; required: readonly string[]; excluded: readonly string[] }[] } = { pages: [], recall: [] };
function line(text: string) { report.push(text); console.log(text); }
const expected = new Map<string, string>();
const counters = new Map<string, boolean[]>();
function check(name: string, pass: boolean) {
  const checks = counters.get(name) ?? [];
  checks.push(pass);
  counters.set(name, checks);
  return pass;
}
const start = Date.now();
async function evaluate() {
  await redis.ping();
  line("# 主题记忆实测\n");
  line(`模型 ${model.modelId}，开始时间 ${new Date().toISOString()}。合成对话分批送入正式写入接口。每批手动排空队列，不等待计时器。\n`);
  line("评分按来源消息、证据词和主题编号核对，标题供人工复核。候选命中只统计已有主题。\n");
  for (const [i, batch] of batches.entries()) {
    const ids = batch.map(() => crypto.randomUUID());
    for (const [j, [user, , assistant]] of batch.entries()) {
      memory.ingestTurnAsync(main, user, assistant ?? "明白。", { messageId: ids[j], explicit: false });
    }
    await memory.flush(main);
    const d = decisions[i];
    if (!d) throw batchError ?? new Error("Batch did not complete");
    const before = new Map(expected);
    line(`## 第 ${i + 1} 批，候选 ${d.candidates.length} 个，累计 ${Math.round((Date.now() - start) / 1000)} 秒\n`);
    for (const [j, [user, labels]] of batch.entries()) {
      const id = ids[j];
      const groups = d.groups.filter(g => g.facts.some(f => f.source.id === id));
      const results: boolean[] = [];
      if (typeof labels === "string") {
        results.push(check(labels === "ignore" ? "忽略" : "暂缓", (labels === "ignore" ? d.ignored : d.deferred).includes(id)));
      } else {
        for (const [name, keyword] of Object.entries(labels)) {
          const target = before.get(name);
          if (target) results.push(check("旧主题进入候选", d.candidates.some(t => t.tag === target)));
          const match = groups.filter(g => g.facts.some(f => f.source.id === id && f.text.includes(keyword)));
          const previous = expected.get(name);
          const tag = match[0]?.tag;
          const ok = match.length === 1 && (previous ? tag === previous : ![...expected.values()].includes(tag));
          results.push(check(previous ? "续写正确" : "独立建题", ok));
          if (!previous && tag) expected.set(name, tag);
        }
        results.push(check("单轮主题数", groups.length === Object.keys(labels).length));
      }
      const titles = groups.map(g => g.title).join("、") || (d.ignored.includes(id) ? "忽略" : "暂缓");
      line(`- ${results.every(Boolean) ? "通过" : "待查"} · ${user} → ${titles}`);
    }
    report.push("", ...d.groups.flatMap(g => g.facts.map(f => "  - " + g.title + " · " + f.text)), "");
  }
  await memory.drain();
  // Submit the fixed batches first. A poller started afterwards must still
  // discover any unfinished page checks in the persistent queue.
  stopTopics = memory.startTopicProcessing();
  const config = await run.request<{ config: { retain_extraction_mode: string } }>(main, "/config");
  check("只存已提取的事实", config.config.retain_extraction_mode === "chunks");
  const facts = await run.request<{ items: { text: string; tags: string[]; metadata: Record<string, string> }[] }>(main, "/memories/list?limit=100");
  for (const d of decisions) for (const group of d.groups) for (const f of group.facts) {
    check("事实原文与来源", facts.items.filter(row => row.metadata?.message_id === f.source.id &&
      row.metadata.session_id === main.id && row.tags.includes(group.tag) && row.text === f.text).length === 1);
  }
  check("不记录助手单方面建议", !facts.items.some(row => row.text.includes("南风")));
  const pages = await api.directory();
  const deadline = Date.now() + 100_000;
  let settled = false;
  let peakLag = 0;
  do {
    const stats = await run.stats();
    const current = await api.directory();
    const ready = pages.filter(p => current.some(c => c.pageId === p.pageId && c.stale === false)).length;
    console.log("已刷新页面", ready, "/", pages.length, "待处理", stats.pending_operations);
    if (!stats.pending_operations && !stats.pending_consolidation && !stats.operations_by_status.processing) {
      peakLag = Math.max(peakLag, pages.length - ready);
      if (ready === pages.length) { settled = true; break; }
    }
    await Bun.sleep(1000);
  } while (Date.now() < deadline);
  check("队列清空且页面覆盖最新写入", settled);
  line("队列空闲时最多仍有 " + peakLag + " 页落后，最终" + (settled ? "全部追上最新写入。" : "等待最新页面超时。"));
  line("\n## 主题页面\n");
  for (const page of pages) {
    const p = await run.request<{body: string | null; tags: string[]}>(main, "/pages/" + page.pageId);
    const evidence = decisions.flatMap(d => d.groups.filter(g => g.tag === page.tag).flatMap(g => g.facts.map(f => f.source.user)));
    artifacts.pages.push({ tag: page.tag, title: page.title, body: p.body ?? "", evidence });
    const valid = check("页面有正文与唯一标签", !!p.body && p.tags.length === 1 && p.tags[0] === page.tag);
    if (page.tag === expected.get("表达")) {
      check("偏好页不夹带私人标识", !!p.body && !/暮云|南风/.test(page.title + p.body));
      check("连续写入的两条要求都进入正文", !!p.body && /短句|简短的?句/.test(p.body) && /编号|序号|有序列表|数字列表/.test(p.body));
    }
    check("标题不含已变更的旧值", !/B17|洛川|1600|青沙|知竹/.test(page.title));
    line("- " + page.title + (valid ? "" : "（尚无有效正文）"));
    report.push("\n> " + (p.body || "空").replaceAll("\n", "\n> ") + "\n");
  }
  line("\n## 按需召回\n");
  for (const [q, markers, unrelated] of [
    ["我春假和父母住在哪，住宿预算改成了多少？", ["墨兰", "1300"], ["陶艺", "展位", "剧场"]],
    ["杭州那场行业展会的新展位和对接人是谁？", ["D26", "董遥"], ["春假", "客栈", "洛川"]],
    ["回声的演出场地和小说主角后来各改成什么了？", ["北岸", "许晴"], ["春假", "展位", "客栈"]],
    ["我外婆口述史的音频存在什么地方？", ["松果"], ["陶艺", "春假", "展位"]],
    ["我的回复格式和句子长度有什么偏好？", ["短句", "编号"], ["暮云", "南风"]],
  ] as const) {
    const text = await memory.recall(main, q);
    artifacts.recall.push({ question: q, text, required: markers, excluded: unrelated });
    const pass = check("召回证据齐全", markers.every(marker => text.includes(marker)));
    const focused = check("排除无关主题", unrelated.every(marker => !text.includes(marker)));
    line("- " + (pass && focused ? "通过" : "待查") + " · " + q);
    report.push("\n~~~text\n" + text + "\n~~~\n");
  }
}

try {
  await evaluate();
} catch (error) {
  line("评估中断 " + (error instanceof Error ? error.message.slice(0, 140) : "unknown"));
  process.exitCode = 1;
} finally {
  stopTopics?.();
  await memory.drain();
  line("\n## 实测汇总\n");
  for (const [name, values] of counters) {
    line(`- ${name} ${values.filter(Boolean).length}/${values.length}`);
    if (!values.every(Boolean)) process.exitCode = 1;
  }
  const cleanup = await Promise.allSettled([run.remove(main), cleanTopicQueue(redis, run.id)]);
  redis.disconnect();
  if (cleanup.some(c => c.status === "rejected")) { line("需检查测试库清理 " + run.id); process.exitCode = 1; }
  await mkdir("reports", { recursive: true });
  const path = "reports/topics-" + run.id + ".md";
  await Bun.write(path, report.join("\n") + "\n");
  if (process.env.AGENT_EVAL_OUTPUT) await Bun.write(process.env.AGENT_EVAL_OUTPUT + "/topics.json",
    JSON.stringify({ ...artifacts, path, checks: Object.fromEntries(counters), decisions, batches, ok: !process.exitCode }, null, 2));
  console.log("报告", path);
}
