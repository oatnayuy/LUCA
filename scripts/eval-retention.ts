import { mkdir } from "node:fs/promises";
import { readWorkerEnv } from "../src/config/env";
import { createModels } from "../src/llm/provider";
import { parseDreamConfig } from "../src/memory/dreaming/config";
import { compile, propose, recoverOmissions } from "../src/memory/dreaming/plan";
import { decideTopics } from "../src/memory/topics";

// Labels and evidence checks stay out of the model input. Force a complete miss
// on the recovery path, even for turns that the online writer handled correctly.
type Example = { text: string; keep?: RegExp[]; omit?: RegExp };
const pending = /未|没|待定|待决定|待确认|尚不|不确定|\b(?:undecided|still open|(?:not|(?:has|have|had)n['’]t) (?:yet )?(?:decided|chosen|settled|confirmed))\b/i;
const batches: Example[][] = [
  [
    { text: "你能推荐一种新的署名风格吗？我还没做决定。" },
    { text: "我还没决定是否续租工作室。", keep: [/续租/, pending] },
    { text: "每周三我都在体育馆训练。能推荐一首热身曲吗？我还没选好。", keep: [/周三/, /体育馆/], omit: /热身曲|歌曲|没选/ },
    { text: "如果我将来学画画，你推荐哪种画笔？" },
  ], [
    { text: "译成英语：‘我还没决定要不要离开这个团队。’" },
    { text: "我的毕业展已经定在六月。毕业展的场馆还没定。", keep: [/毕业展/, /六月|6月/, /场馆|场地/, pending] },
    { text: "帮我想几种插图配色吧，我还没有决定用哪种。" },
    { text: "往后每次打印资料我都只用再生纸。", keep: [/再生纸/] },
  ], [
    { text: "Suggest a few fonts. I haven't decided on one yet." },
    { text: "I haven't decided whether to renew my parking permit.", keep: [/parking permit/i, pending] },
    { text: "What are some alternatives for a team name?" },
    { text: "My conference talk is booked for May. The venue for my conference talk is still open.", keep: [/May/i, /venue/i, pending] },
  ], [
    { text: "我还没决定下次出游去哪儿。", keep: [/出游|旅行|旅游|出行/, pending] },
    { text: "今天帮我挑个背景图吧，暂时还没想好。" },
    { text: "我负责下个月的志愿者培训。培训地点还没有确定。能帮我推荐场地吗？", keep: [/培训/, /地点|场地/, pending], omit: /推荐/ },
    { text: "谢谢，晚点再说。" },
  ],
];

// Keep extra checks separate so the original cohort stays comparable.
const additional: Example[][] = [
  [
    { text: "海报上写什么好？给我几个点子，我还没想好。" },
    { text: "我还没决定要不要加入学校的辩论队。", keep: [/辩论/, pending] },
    { text: "我们已经预订了周日的排练室。能帮我想几个开场白吗？我还在犹豫。", keep: [/周日|星期日|礼拜天/, /排练/], omit: /开场/ },
    { text: "假设我又搬家了，会多出哪些费用？" },
  ], [
    { text: "Please rewrite this more gently: I haven't decided if I will return to work." },
    { text: "My piano lesson is now every Friday, no longer on Monday.", keep: [/Friday/i, /piano/i] },
    { text: "Can you give me some names for a podcast? I'm still undecided." },
    { text: "My library card expires in July. I haven't decided whether to renew my library card.", keep: [/July/i, /library/i, pending] },
  ], [
    { text: "以前我不喝咖啡，现在可以喝了，但只喝低因的。", keep: [/低因|低咖啡因/] },
    { text: "我想听几个谜语，暂时不知道选哪一类。" },
    { text: "我的研究报告月底提交。研究报告的标题未定。请推荐几个标题。", keep: [/月底|月末/, /标题|题目/, pending], omit: /推荐/ },
    { text: "我看过你的建议了，多谢。" },
  ], [
    { text: "来几个有趣的用户名吧，先不决定用哪个。" },
    { text: "我决定不再续订周刊了。", keep: [/周刊/, /不再|取消|停|不续/] },
    { text: "我养的猫叫「九月」。", keep: [/九月/, /猫/] },
    { text: "这句话怎么断句更好：我还没定下来是否下个月去进修。" },
  ],
];

if (!process.argv.includes("--live")) throw new Error("Use --live for paid inference");
const env = readWorkerEnv();
const config = parseDreamConfig(env.DREAMING_CONFIG);
const models = createModels(env);
const offline = models[config.model];
const timestamp = "2026-12-01T09:00:00Z";
type Path = "带历史" | "在线" | "整轮补漏" | "同轮补漏";
type Check = { round: number; path: Path; input: string; expected: string; facts: string[]; deferred: boolean; ok: boolean };
const rows: Check[] = [];
function score(round: number, path: Path, item: Example, facts: string[], deferred = false) {
  const body = facts.join("\n");
  const ok = !deferred && (item.keep ? item.keep.every(re => re.test(body)) && !item.omit?.test(body) : !facts.length);
  rows.push({ round, path, input: item.text, expected: item.keep ? "保留" : "不写", facts, deferred, ok });
}

async function compare(round: number, batch: Example[]) {
  const turns = batch.map(({ text: user }, i) => ({
    user, timestamp, id: String(i), sessionId: "trial", explicit: false, assistant: "OK",
  }));
  const sources = turns.map(({ user, id, sessionId }) => ({ text: user, id, sessionId, timestamp, unassigned: true }));
  const review = { topics: [], facts: [], sources, now: new Date(timestamp) };
  const [decision, edits] = await Promise.all([
    decideTopics(models.gate, turns, [], []),
    recoverOmissions(offline, review, [], config.timeoutMs),
  ]);
  const { changes, rejected } = compile(review, config.deep, edits);
  if (rejected) throw new Error("Invalid recovery edits");
  for (const [i, item] of batch.entries()) {
    const id = turns[i].id;
    score(round, "在线", item, decision.groups.flatMap(g => g.facts.filter(f => f.source.id === id).map(f => f.text)),
      decision.deferred.includes(id));
    score(round, "整轮补漏", item, changes.flatMap(c => c.kind === "add" && c.source.id === id ? [c.text] : []));
  }
}

// One clause is already stored. Only the missing durable clause should be added.
async function partial(round: number) {
  const topic = { id: "topic:trial", title: "毕业演出", scope: "本届毕业演出的筹备" };
  const known = "毕业演出定在六月。";
  const extra = "毕业演出的场地还没决定。";
  const text = known + extra + "推荐几款纪念贴纸吧，我还没选好。";
  const review = { now: new Date(timestamp), topics: [topic],
    sources: [{ id: "s", text, timestamp, sessionId: "trial" }],
    facts: [{ id: "f", document: "d", source: "s", time: timestamp, topic: topic.id, text: known }] };
  const edits = await propose(offline, review, config.daily, config.timeoutMs);
  const { changes } = compile(review, config.daily, edits);
  score(round, "同轮补漏", { text, keep: [/场地/, pending], omit: /贴纸|推荐|六月/ },
    changes.flatMap(c => c.kind === "add" ? [c.text] : []));
}

// A related earlier fact must not promote a transient request, but it can resolve a revision.
async function withHistory(round: number) {
  const topic = { id: "topic:trial", title: "月刊", scope: "用户主编的月刊" };
  const previous = { id: "past", user: "我主编的月刊每月十号出版。", assistant: "明白。",
    timestamp, sessionId: "trial", explicit: false };
  const items: Example[] = [
    { text: "给这份刊物推荐几款封面字体吧，我还没定。" },
    { text: "对了，它的出版日改到每月十八号。", keep: [/十八|18/, /月刊|刊物|出版/] },
  ];
  const turns = items.map(({ text }, i) => ({ ...previous, user: text, id: String(i) }));
  const decision = await decideTopics(models.gate, turns, [previous], [topic]);
  for (const [i, item] of items.entries()) {
    const facts = decision.groups.flatMap(g => g.facts.filter(f => f.source.id === turns[i].id).map(f => f.text));
    score(round, "带历史", item, facts, decision.deferred.includes(turns[i].id));
  }
}

const extended = process.argv.includes("--extended");
const dir = "reports/retention-" + crypto.randomUUID();
await mkdir(dir, { recursive: true });
console.log("记忆取舍对照", dir);
for (let round = 1; round <= 3; round++) {
  if (extended) {
    for (const batch of additional) await compare(round, batch);
    await withHistory(round);
  } else {
    for (const batch of batches) await compare(round, batch);
    await partial(round);
  }
  await Bun.write(dir + "/checks.json", JSON.stringify({ extended, online: models.gate.modelId, offline: offline.modelId, rows }, null, 2));
  console.log("完成第", round, "轮，累计通过", rows.filter(r => r.ok).length, "/", rows.length);
}
for (const path of new Set(rows.map(r => r.path))) {
  const checks = rows.filter(r => r.path === path);
  console.log(path, checks.filter(r => r.ok).length, "/", checks.length);
}
const online = rows.filter(r => r.path === "在线");
const paired = online.filter(r => r.ok && rows.some(o =>
  o.path === "整轮补漏" && o.round === r.round && o.input === r.input && o.ok));
console.log("同题两边都通过", paired.length, "/", online.length);
if (rows.some(r => !r.ok)) process.exitCode = 1;
