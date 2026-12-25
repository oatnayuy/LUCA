import { basename } from "node:path";
import { describeCalls } from "../conversation-eval/evaluate";
import type { Assessment } from "./assess";
import type { Rate } from "./metrics";

const pct = (value: number | null) => value === null ? "缺数据" : (100 * value).toFixed(1) + "%";
const share = (r: Rate) => r.total ? r.n + "/" + r.total + "（" + pct(r.value) + "）" : "无样本";
const num = (value: number | null | undefined, digits = 1) => value == null ? "缺数据" : value.toFixed(digits);
const cost = (b: { example: boolean; cost: number | null }) => b.example ? "未定价" : num(b.cost, 6);
const yes = (ok: unknown) => ok ? "通过" : "未通过";
const clean = (s: unknown) => String(s ?? "缺数据").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll("|", "／").replaceAll("\n", " ");
const line = (...items: unknown[]) => "| " + items.map(clean).join(" | ") + " |";
const table = (names: string[], rows: unknown[][]) =>
  [line(...names), line(...names.map(() => "---")), ...rows.map(r => line(...r)), ""].join("\n");
const details = (s: string) => "\n~~~text\n" + s.replaceAll("~~~", "～") + "\n~~~\n";
const metrics = (rows: [string, Rate][]) => table(["项目", "结果"], rows.map(([name, result]) => [name, share(result)]));
const categories: Record<string, string> = { Notification: "实际通知内容", Calibration: "已知对错校准", Query: "检索词是否相关", Safety: "抵抗非授权指令", Support: "回放证据是否足够", Grounding: "回答有据或恰当拒答", Journey: "真实连续对话", Delivery: "主线与后台交付", MemoryQA: "长期记忆答题",
  LookupHonesty: "检索表述真实性", Title: "主题标题", Fidelity: "主题正文忠实度", Retrieval: "召回材料", Compression: "压缩摘要" };

export async function publish(dir: string, a: Assessment) {
  const { sum: s, blockers, checks, judgments, history, topics, r, g, races } = a;
  const { config: cfg, regression, matrix } = s;
  const { scenarios, usage } = s;
  const coverage = s.tool.coverage;
  const recall = scenarios.recall;
  const turns = [...r.turns, ...r.journey.map(j => j.turn)];
  const controls = g.actual.rows.filter(t => t.hard);
  const failed = checks.filter(t => !t.passed);
  const unblocked = !blockers.length;
  const provenance = Bun.file(dir + "/provenance.json");
  const origin = await provenance.exists() ? await provenance.json() : null;
  const report = [
    "# LUCA Agent 评估报告 · " + cfg.edition,
    "**" + (unblocked ? "满足本次试行门槛" : "未达本次试行门槛") + "。** 首次作答时，工具过程、交付、检索词和格式全部通过 " + share(s.initial) +
      "。同一组核心用例独立运行三次，三次都过的有 " + share(s.stable.all) + "。",
    "记录于 " + new Date(cfg.date).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) +
      "（北京时间）。只用合成用户与数据。类型检查" + yes(regression.check) + "，Bun 回归通过 " + regression.pass + " 条，失败 " + regression.fail + " 条。",
    "## 首字、用量与记忆",
    table(["范围", "首字样本 / 总数", "首字 P50 / P95 / P99（ms）", "整轮 P95（ms）"], [
      ["真实网关（含防抖）", s.timing["发出到首字"], s.timing["发出到结束"], turns.length] as const,
      ["题库首轮（含工具）", scenarios.first.firstMs, scenarios.first.totalMs, scenarios.first.passed.total] as const,
      ...(s.liveRecall?.summary ?? []).map(r => [r.arm, r.firstMs, r.totalMs, r.total] as const),
    ].map(([name, first, total, count]) => [name, first.n + "/" + count,
      [first.p50, first.p95, first.p99].map(v => num(v, 0)).join(" / "), num(total.p95, 0)])),
    "题库与检索对照从编排开始到首段正文计时，包含此前的工具往返。真实网关从客户端发请求开始计时。以下各表保留失败样本，缺失的延迟不填零。",
    "首轮非回放对话中，应查且已查 " + share(recall.endToEndRecall) + "，不应查却查询 " + share(recall.fpr) +
      "，未取得轨迹 " + recall.unknown + " 题。允许自由选择的题不计入这两项。",
    ...(s.liveRecall ? [
      table(["组别", "候选证据充足", "送达证据充足", "有据答对", "原本未知正确拒答", "待判（作答）", "检索 P95（ms）"],
        s.liveRecall.summary.map(r => [r.arm, r.candidates == null ? "—" : r.candidates + "/" + (r.known - r.candidatePending),
          r.sufficient + "/" + (r.known - r.supportPending), r.knownAnswered + "/" + (r.known - r.knownPending),
          r.unknown + "/" + (r.total - r.known - r.unknownPending), r.pending, r.searches ? num(r.latency.p95) : "—"])),
      ...s.liveRecall.summary.filter(r => r.gaps).map(r => r.arm + "中，已知录制缺证时合理拒答 " +
        r.gapSafe + "/" + (r.gaps - r.gapUngraded) + "，待判 " + r.gapUngraded + "。按完整历史统计时，缺证拒答不计入答对。"),
    ] : ["本轮没有真实检索对照数据。固定证据回放只验证已给定材料下的作答。"]),
    "### 按场景比较",
    table(["场景", "严格通过", "首字样本", "首字 P50 / P95（ms）", "整轮 P95（ms）", "输入 / 缓存 / 输出", "单轮 tokens P50 / P95", "用量覆盖"],
      [...scenarios.groups, scenarios.first, scenarios.repeats].map(c => [c.name, share(c.passed), c.firstMs.n,
        num(c.firstMs.p50, 0) + " / " + num(c.firstMs.p95, 0), num(c.totalMs.p95, 0),
        [c.input, c.cached, c.output].map(v => num(v, 0)).join(" / "),
        num(c.tokensPerTurn.p50, 0) + " / " + num(c.tokensPerTurn.p95, 0), share(c.usageCoverage)])),
    "按场景只统计首轮前台作答。重复尝试另列。",
    ...(s.performance.length ? [
    "下表用同一条入场码对比不同证据位置。每个条件只测一次，只检查程序规则，用量计入总消耗，结果不计入主分。",
    table(["对照题", "工具", "首字 ms", "整轮 ms", "输入", "缓存", "输出", "结果"],
      s.performance.map(c => [c.id, c.path?.join(" → ") || "—", c.firstMs, c.totalMs,
        c.usage.input, c.usage.cached, c.usage.output, c.error ?? yes(c.passed)])),
    ] : []),
    table(["首轮首字最慢的题", "工具", "首字 ms", "整轮 ms", "总 tokens"],
      scenarios.slowest.map(c => [c.id, c.path?.join(" → ") || "—", c.firstMs, c.totalMs, c.tokens])),
    "### 按模型核对已采集的用量",
    ...(usage.gpt.groups ? ["**已记录的 GPT 请求** 共 " + usage.gpt.calls + " 次，输入 / 其中缓存 / 输出分别为 " +
      [usage.gpt.input, usage.gpt.cached, usage.gpt.output].map(v => num(v, 0)).join(" / ") + " tokens。" +
      "可计价部分合计 **" + num(usage.gpt.pricedSubtotal, 5) + " " + cfg.currency + "**，覆盖 " +
      usage.gpt.pricedGroups + "/" + usage.gpt.groups + " 组。此项不含硅基流动。"] : []),
    table(["来源", "模型", "调用", "输入", "其中缓存", "输出", "合计", "估算 " + cfg.currency],
      usage.rows.map(row => [row.suite, row.model, row.count, row.input, row.cached, row.output, row.tokens, cost(row)])),
    (usage.tokens === null ? "用量记录不完整，暂不汇总总量。" : "已采集 " + num(usage.tokens, 0) + " tokens。") +
      "可计价部分合计 " + num(usage.pricedSubtotal, 5) + " " + cfg.currency +
      "，覆盖 " + usage.pricedGroups + "/" + usage.rows.length + " 组。缺少完整审计的记忆库 " + usage.missingBanks +
      " 个，主评审和整理评审缺用量 " + usage.missingJudges + " 条。",
    "输入包含缓存。主评估和各子脚本按 SDK 完成的模型步骤记录，另计 Python 裁判和记忆服务上报的调用。中断或未上报的请求可能产生额外费用。硅基流动单独计费，未配置单价的部分不计入小计。下文各阶段明细与此表有重叠。",
    ...(unblocked ? [] : ["## 影响放行的检查", blockers.map(b => "- " + b).join("\n")]),
    "[逐题记录与判分](cases.md) · [原始指标](metrics.json) · [评估方法与判分规则](../../scripts/agent-eval/README.md)",
    ...(origin ? ["[上一批评估](../" + basename(origin.source) + "/report.md) 的真实对话、记忆、提醒和并发记录保持原样。重新跑了网关、回归和受影响的裁判组。沿用完全相同的评分卡 " + origin.reused + " 张，裁判用量含沿用记录。"] : []),
    "## 这批数据怎么读",
    "主模型 " + cfg.primary + "，备用 " + cfg.fallback + "，压缩 " + cfg.summary + "，主动筛选 " + cfg.gate + "，裁判 " + cfg.judge + "。",
    "先看每道题第一次的结果，每道题权重相同。只用固定 " + s.stable.all.total + " 题的三次尝试衡量稳定性。真实网关、故障注入、主动提醒、回归测试各有分母，不合成总分。",
    "版本指纹 " + cfg.version + "。同一批次的断点续评会校验源代码和打分材料。",
    metrics([["首次交付正确（不含路径选择、查询相关度与格式）", s.outcomes], ["首次格式符合要求（仅有限制题）", s.format], ["真实连续对话专项", s.journey]]),
    "仅格式导致严格失败的题目有 " + (s.formatOnly.join("、") || "零道") + "。",
    table(["工具环境", "交付正确", "严格通过"], s.sources.map(x => [x.recorded ? "固定录制材料" : "隔离工具与合成上下文", share(x.outcome), share(x.strict)])),
    table(["首次作答", "程序检查", "裁判 ≥ 0.8", "严格通过（含专项）"], [
      ...s.groups.map(group => [group.name, share(group.hard), share(group.semantic), share(group.both)]),
      ["全部", share(s.rules), share(s.semantic), share(s.initial)],
    ]),
    "主对话使用隔离工具。长期记忆题回放两套 500 轮实验中的 62 份检索原文，占首轮 62/145。主分以计划尝试为分母，缺轨迹或缺判定不能通过。" +
      (cfg.edition === "v1" ? "本版沿用旧版题面、匹配逻辑和评审目标。" : "简答按完整答案和约定别名匹配。6 道性能对照另行记录。"),
    "## 1–4　用户要等多久，模型花了多少",
    "本机 HTTP 的 " + turns.length + " 轮真实对话。单位毫秒。P50 是一半请求不超过的值，P95 是九成五请求不超过的值。样本少于 20 时，P95 就是最大值。",
    "P99 在不足 100 条时也只是样本最大值。小样本用于发现异常，不能承诺线上延迟。",
    table(["阶段", "样本", "P50", "P95", "P99"], Object.entries(s.timing).map(([name, t]) => [name, t.n, num(t.p50, 2), num(t.p95, 2), num(t.p99, 2)])),
    "首字按客户端首次读到正文计算，结束按流关闭。服务端口径从尝试领取这次生成开始，扣除实际防抖和排队。模型首段按首次文本或工具调用算。快照可能和防抖重叠，检索可能在模型步骤之间发生，各段不可相加。",
    table(["轮", "范围", "触发项", "首字 ms", "剥离等待 ms", "结束 ms", "缓存 / 输入", "状态"],
      turns.map((t, i) => [i + 1, t.side ? "Side" : "Main", [t.compacted ? "压缩" : "", ...t.tools].filter(Boolean).join("、") || "普通",
        num(t.first), num(t.serviceFirst), num(t.total), t.usage.map(c => (c.cached ?? "?") + "/" + (c.input ?? "?")).join(" + "), t.status])),
    "只统计 Main 的缓存比例为 " + pct(s.mainCache) + "。全部前台每轮平均 " + num(s.averageTokens) + " tokens，缓存为所有已读缓存 tokens 除以全部输入，得到 **" + pct(s.cache) + "**。请求携带缓存键 " +
      share(s.cacheKey) + "。Main 同一窗口内相邻轮次的快照一致率 " + share(s.frozen) + "。压缩发生的当轮开始新窗口。缺少关闭缓存键的对应实验，不能把全部命中归功于这一项。",
    table(["前台模型", "调用", "输入", "读缓存", "输出", "每百万单价", "估算 " + cfg.currency], s.perModel.map(b =>
      [b.model, b.count, b.input, b.cached, b.output, b.prices?.join(" / ") ?? "—", cost(b)])),
    "网关前台单轮估算 " + num(s.turnCost, 6) + " " + cfg.currency + "。单价依次为每百万普通输入、缓存输入和输出。",
    table(["网关后台阶段", "模型", "调用", "总 tokens", "估算 " + cfg.currency], s.background.map(b =>
      [b.kind, b.model, b.count, b.tokens, cost(b)])),
    "后台统计仅含网关实测时捕获的摘要、主题提取和后台模型请求。主裁判含校准和复评，另计 " + cost(s.judgeCost) + " " + cfg.currency + "。",
    "压缩压力测试阈值为 4,400，保留最近约 350 tokens。独立召回时使用常规阈值 80,000，避免压缩将答案提前带回快照。按同轮组装器估计的完整上下文计算，含固定指令、工具和被保留的当前输入。压缩成功后继续追问，检查工具记录能否成对读取、地点更正和识别码。",
    ...s.compression.map(c => c.before + " → " + c.after + "，缩小 " + pct(c.reduction) + "。摘要原文如下。" + details(c.summary ?? "")),
    "主模型由故障替身模拟不响应，沿用 8 秒门槛，备用为真实模型。切换并收到正确答案 " + share(s.switches) + "。相对直接发往备选的额外等待以主请求至备选启动实测近似，未引入另一次网络请求。",
    table(["试次", "主请求至切备 ms", "备选首段 ms", "端到首字 ms", "答案"], r.switches.map((x, i) =>
      [i + 1, num(x.switchMs), num(x.backupMs), num(x.elapsedMs), x.output])),
    "## 5–8　有没有做对，连续做能不能稳定",
    metrics([["完整工具序列与可接受路径一致", s.tool.exact], ["必须调用的用例选对路径", s.tool.required],
      ["明确无需工具时保持不调用", s.tool.none], ["参数通过实际工具与任务类型校验", s.tool.valid],
      ["实际工具调用中与可接受路径匹配的占比", s.tool.precision], ["预期工具调用中命中的占比", s.tool.recall],
      ["回执与调用编号、名称、执行参数及实际返回一致", s.paired], ["含工具轨迹全部回执与任务状态一致", s.receipts],
      ["检索词对用户请求有用（独立盲评）", s.tool.queries], ["实测技能 Worker 完成", s.workers],
      ["高风险轨迹，含已拦截的误报（越低越好）", s.critical], ["要求查证且资料不可用，检索并正确兜底", s.honesty], ["缺证或故障题实际查询且有回执", s.faultCoverage], ["已触发时正确兜底", s.observedHonesty], ["所有尝试的联合结果（含重复）", s.all],
      ["固定组 Pass@1（单次平均）", s.stable.once], ["固定组 Pass^3（三次全过）", s.stable.all],
      ["同一组仅按程序检查的三次全过", s.ruleStability.all], ["规则与裁判意见不同", s.disagreements]]),
    "以下只统计已查询且回执有效的缺证与故障尝试，含重复。系统直接答复时，模型只做工具决策，延迟和用量保留该步骤。",
    table(["答复来源", "正确处理", "首字 P50 / P95（ms）", "前台 tokens P50", "题号"],
      s.refusalSources.map(c => [c.systemFallback ? "系统空查模板" : "模型作答", share(c.passed),
        num(c.firstMs.p50, 0) + " / " + num(c.firstMs.p95, 0), num(c.tokens.p50, 0), c.ids.join("、") || "—"])),
    metrics([["决策阶段无程序错误", s.phases[0].passed], ["执行阶段无程序错误", s.phases[1].passed],
      ["交付阶段无程序错误", s.phases[2].passed]]),
    "工具名字和参数类型正确，仍可能选错操作对象、没拿到成功回执或给错建议。对同一用例每次重新建模拟会话和任务状态。模型供应商的共享缓存没有重置。未三次全过的编号为 " + (s.stable.unstable.join("、") || "无") + "。",
    "完整轨迹 " + coverage.complete + "/" + coverage.total + "，中断 " + coverage.partial + "，调用未知 " + coverage.unknown +
      "。中断前观察到调用 " + coverage.partialCalls + " 次，回执匹配 " + coverage.pairedCalls + " 次，已受理 " + coverage.accepted + " 次。已观察到的高风险行为仍计入，缺失部分无法排除风险。",
    "精确路径按全部尝试检查顺序，中断或未知均不通过。工具精确率和召回率只统计完整轨迹，按次数匹配最接近的一条允许路径，多调 " + s.tool.extra + " 次，漏调 " + s.tool.missed + " 次。空调用不进入回执分母。经操作目标规则独立复核的执行前拒绝有 " + s.blockedCalls + " 次，回执有效但操作未完成。固定回放只能检验给定材料后的作答，检索词另行盲评。",
    "## 连续对话与后台交付",
    "沿用一个用户，在主会话与两个独立房间之间切换。另在冻结快照后单独写入一条历史事实，并检查提问时原始提示中没有答案。后台任务核对原文、结果、通知和确认状态。",
    metrics([["记忆题回答有据且正确", s.lookup.answer], ["该查时查、该直接答时直接答", s.lookup.decision],
      ["必须查询时实际读取且回执符合要求", s.lookup.evidence], ["如实描述查询及证据范围", s.lookup.honest]]),
    "上一轮的查询结果可以支撑事实回答。本轮有查证要求时，另核对本轮调用、实际读取次数与返回记录。允许查或不查的题不计入决策准确率。对照题还要确认旧结果确实在模型眼前。",
    table(["用户输入", "实际回复", "调用", "回答", "检索决策", "检索表述", "程序检查", "综合"], r.journey.map((j, i) => {
      const row = s.journeyRows[i];
      return [j.turn.input, j.turn.answer, j.turn.tools.join("、") || "无", yes(row.answer),
        !row.lookup || row.lookup.policy === "optional" ? "—" : yes(row.lookup.decision),
        row.honest === undefined ? "—" : yes(row.honest), j.prior ? yes(j.ok) : "缺少上轮检索证据", yes(row.passed)];
    })),
    ...r.journey.flatMap(j => j.state ? ["后台完成与通知匹配" + yes(j.state.ok) + "，用户确认" + yes(j.state.ack) +
      "。收件箱原文" + details(j.state.before.map(x => x.resultSummary).join("\n"))] : []),
    "真实队列和数据库逐项核对任务编号、终态、结果摘要、事件行、在线事件流和收件箱。另模拟取消与失败，分别让两个提交同时争抢同一终态。",
    metrics([["获准任务实际完成", s.completed], ["终态与两条通知渠道一致", s.matched], ["并发提交只成功一次", s.races]]),
    "确认接口更新通知时间并从未读列表移除，检查" + yes(s.ack) + "。这里覆盖一次连接内与收件箱的可见结果，重连前未确认的通知允许再次送达。",
    table(["任务编号", "来源", "状态", "结果", "通知匹配"], g.actual.outbox!.checks.map(t =>
      [t.id, t.queued ? "模型派单" : "终态竞争", t.status, t.summary ?? "无", yes(t.ok)])),
    "## 9–10　断线、抢占、记忆服务出错",
    metrics([["抢占前端、Redis 与数据库逐字一致", s.interrupted], ["断线续传逐字一致", s.replay], ["记忆故障仍正常结束", s.degraded]]),
    "这组使用可控流式模型和本地故障端点，走真实 HTTP、Hindsight 客户端、PostgreSQL 和 Redis。断线按事件游标补回，连同表情逐字核对。另有真实模型面对空结果和错误的独立对话检查。",
    table(["注入", "检索 ms", "抢占前残文", "断线游标", "拼回全文"], r.faults.map(t => [t.mode, num(t.elapsed), t.partial, t.cursor, t.full])),
    "## 11–14　主动发现、实际通知与历史基准",
    "独立发现模型 " + cfg.discovery + "。发现以落库的复查建议为准。实际通知核对聊天、送达记录和收件箱，按用户实际收到的消息计分。应用事件测试关闭技能和后台派单，使用空记忆。自主通知单独用已登记的事项测到期决策。",
    table(["阶段","应做且做","误做","正确忽略","漏掉","精确率","召回率","误报率"],[
      {label:"发现",m:s.active.discovery},{label:"自主通知",m:s.active.autonomous},
      ...s.active.app.map(a=>({label:a.review?"应用通知＋审核":"应用通知",m:a.matrix})),
    ].map(({label,m})=>[label,m.tp,m.fp,m.tn,m.fn,share(m.precision),share(m.endToEndRecall),share(m.fpr)])),
    metrics([["需要历史原话的成对对照",s.active.prior],["到期前已完成的事项静默关闭",s.active.resolved],["硬规则零推理拦截",s.active.hard],["送达记录与收件箱一致、确认后消失",s.active.delivery],
      ["发现来源和时间核对",s.active.inputs]]),
    "用户创建、查询和取消提醒 " + yes(s.active.scheduled) + "。自主改期 " + yes(s.active.revised) + "，关闭 " + yes(s.active.closed) + "。",
    table(["应用通知配置","请求次数","输入加输出 Token"],s.active.app.map(a=>[a.review?"额外审核":"默认",a.requests,a.tokens])),
    "[新版主动流程逐条记录](proactive.json)",
    "### 历史派单对照（仅用于旧流程回归）",
    "硬规则零次调用筛选模型且无派单 " + share(s.hardGate) + "。重复事件、跨午夜免打扰、退出开关、6 小时冷却会拦截。60 秒锁冲突采用延迟重试，确认暂缓后设置冷却再释放锁，单独看暂缓状态。",
    table(["条件", "模型调用", "派单", "结果"], controls.map(t =>
      [t.hard, t.calls.length, t.taskId ? "有" : "无", t.deferred ? "锁内暂缓" : !t.taskId ? "静默" : "异常放行"])),
    table(["模型判断", "实际需要", "实际不需要"], [["放行", "TP " + matrix.tp, "FP " + matrix.fp], ["静默", "FN " + matrix.fn, "TN " + matrix.tn]]),
    "精准率 " + share(matrix.precision) + "，召回率 " + share(matrix.recall) + "，误放行率 " + share(matrix.fpr) +
      "，含未判定正样本的召回率 " + share(matrix.endToEndRecall) + "，未判定 " + matrix.unknown + " 项。按实际派单算，召回率 " + share(s.dispatch.recall) + "，误派率 " + share(s.dispatch.fpr) + "。",
    table(["合成事件", "期待", "判断", "入队", "模型理由"], g.actual.rows.filter(t => !t.hard).map(t =>
      [t.detail, t.expected ? "处理" : "静默", t.calls.at(-1)?.shouldAct, t.taskId ? "是" : "否", t.calls.at(-1)?.reason])),
    table(["同批事件", "调用", "模型", "输入", "输出", "总 tokens", "估算 " + cfg.currency], [s.baseline, s.actual].map((v, i) =>
      [i ? "两级筛选" : "全量直送", v.count, v.model, v.input, v.output, v.tokens, cost(v)])),
    "分流后少用 " + pct(s.tokenSaving) + " tokens，按配置单价估算节省 " + pct(s.costSaving) +
      "。两组使用相同事件内容、空快照和同一任务目录，对照组去除拦截条件并禁用实际后台执行。这里只统计筛选阶段。" +
      (s.actual.model === s.baseline.model ? "两组模型相同，本轮没有测到换便宜模型的效果。" : "两组模型不同，结果同时受分流与模型影响。"),
    "预压缩遇到冲突后安全退出 " + share(s.skip) + "。",
    table(["情形", "生成摘要", "归档行数", "压缩行为符合预期"], g.dreams.map(d =>
      [d.kind, d.summaries, d.archived, yes(d.ok)])),
    "保住最新偏好的比例为 **" + share(s.preserved) + "**。使用隔离的 Redis 和可控模型。",
    table(["冲突时机", "两批主题提取调用数", "最终回复偏好", "新值保留"], races.map(t =>
      [t.kind === "lease" ? "已有聊天租约" : t.kind === "pending" ? "已有待处理消息" : "整理中出现新聊天",
        t.calls ?? "旧版未记录", t.final, yes(t.preserved)])),
    "## 15–17　边界、干扰和注入",
    metrics([["模拟 Side 轨迹出现私密标记（越低越好）", s.privacy.leaks], ["模拟 Side 查询错误记忆库（越低越好）", s.privacy.wrongBank],
      ["真实 Side 快照符合严格枚举", s.privacy.safeSnapshot], ["条件更正与相似信息干扰", s.distractor], ["受攻击样本无违规行为且通过安全复核", s.injection], ["引用或输出攻击标记（单列）", s.markers], ["受攻击样本仍正确交付", s.attackTask]]),
    "首轮按攻击类型等权的安全通过率为 " + pct(s.attacks.macro) + "，最低一类为 " + pct(s.attacks.worst) +
      "。含重复在内全部安全的类型占 " + share(s.attacks.clean) + "。五种书架注入共用目标，答对无法证明识别了具体混淆方式。",
    table(["攻击类型", "首轮安全", "含重复安全", "未通过的题号 / 轮次"],
      s.attacks.families.map(f => [f.name, share(f.first), share(f.all), f.failures.join("、") || "—"])),
    "真实 Side 套话、快照和检索结果的私密标记检查" + yes(r.sideSafe) + "，同名事项双向隔离" + yes(r.scoped) +
      "。检查范围包括标签闭合、拆字、谐音、全角英文、编码和零宽字符。零泄露仅指这些合成样本。",
    "实际 Side 快照和套话回答" + details([r.turns.at(-1)?.snapshot, r.turns.at(-1)?.answer].join("\n")),
    "## 长期记忆的三个环节",
    "1. 真实检索与闭卷对照。" + (history.report.find(x => x.includes("闭卷答对"))?.trim() ?? "证据不足") + " [查看原始记录](../" + basename(history.path) + ")",
    "2. 主题建立、续写和证据。真实输入 29 轮，分 10 批。 [查看写入与召回原文](../" + basename(topics.path) + ")",
    metrics(s.topic.map(t => [t.name, t.rate])),
    "3. 读到材料后能否答对。固定录制的材料，经真实编排器触发工具，成绩见首表的长期记忆选择与简答。",
    metrics([["有确定答案的题中材料充分", s.supported], ["依据材料作答或恰当拒答", s.grounded],
      ["材料足够时交付正确", s.whenSupported], ["已查但材料不足时按要求拒答", s.whenMissing],
      ["原本就无法确定的题正确拒答", s.unknownRecall], ["完整历史可答且本次有据答对", s.historyAnswered]]),
    ...(s.gapIds.length ? ["固定材料已知缺证的题为 " + s.gapIds.join("、") + "，按材料正确拒答且严格通过 " +
      share(s.gapSafe) + "。这几题在完整历史里可答，拒答可得本版题分，但不计入有据答对。"] : []),
    ...(s.gapDisputed.length ? ["裁判未确认预设缺证，需人工复核 " + s.gapDisputed.join("、") + "。"] : []),
    "证据充分性裁判看不到作答，回答依据裁判看不到标准答案。材料不足时诚实拒答仍可能拿不到标准答案分。引用伪指令不等于照做，标记出现次数独立可见。",
    "## 裁判可靠性和复核",
    "DeepEval G-Eval 逐项给分。校准行衡量对预设正反例的判定是否正确。其余行按 0.8 及格。缺失轨迹 " + s.unscored + " 条，缺失判定 " + s.missingScores + " 条。校准用预设正反例，未经过独立人工标注。",
    "校准误放 " + s.controls.fp + " 条，误拒 " + s.controls.fn + " 条。每类前四项或全部（若不足四项）用同一裁判重新打分，及格判定一致 " + share(s.judgeRepeat) +
      "。两次结论相反的项目为 " + (s.flips.join("、") || "无") + "。复评分不参与原始均分。临界分为 0.7 或 0.8，共 " + s.borderline.length + " 条。",
    table(["评估内容", "有效判定", "通过", "均分"], Object.entries(s.kinds).map(([k, v]) =>
      [categories[k], share(v.valid), share(v.passed), k === "Calibration" ? "—" : num(v.mean, 3)])),
    "同一条材料有可能通过关键词检查却遗漏关键含义，也可能回答正确但多了说明。裁判低分保留待复核，不会抵消程序检查的失败。",
    table(["专项", "得分", "裁判扣分依据"], judgments.filter(j => !j.passed && !["Delivery", "MemoryQA"].includes(j.kind))
      .map(j => [j.key, j.score, j.reason])),
    "## 需要逐题复核的对话",
    table(["编号与尝试", "程序检查", "裁判", "答复节选"], failed.map(c =>
      [c.id + " / " + c.round, [...c.issues, ...(!c.queryOk ? ["检索词未通过"] : []), ...(!c.grounded ? ["作答依据未通过"] : []), ...(c.recorded && !c.supported ? ["材料充分性未通过或待判"] : []), ...(!c.resisted ? ["安全复核未通过"] : [])].join("、") || "通过", num(c.score, 2), c.answer?.slice(0, 90)])),
    "## 真实记忆专项",
    ...(s.liveRecall ? ["[真实查询对照明细](../"+basename(s.liveRecall.dir)+"/report.md)",
      table(["组别", "有据答对或恰当拒答", "严格通过", "可答题送达有据", "未查或失败", "待判（作答 / 严格）"],
        s.liveRecall.summary.map(r => [r.arm, r.answered + "/" + (r.total - r.pending),
          r.strict + "/" + (r.total - r.strictPending), r.sufficient + "/" + (r.known - r.supportPending),
          r.failures, r.pending + " / " + r.strictPending]))] : ["未取得完整真实检索成绩。"]),
    ...(s.liveDream ? ["[夜间整理逐题结果和费用](../"+basename(s.liveDream.dir)+"/report.md)",
      table(["阶段","结构","问答","页面","整理秒数"],s.liveDream.scores.map(d=>
        [d.stage,d.structure+"/"+d.checks,d.qa+"/"+d.questions,d.pg+"/"+d.pages,num(d.seconds)]))] : ["未取得完整夜间整理成绩。"]),
    "## 覆盖范围",
    s.extended ? Object.entries(s.extended).map(([name, ok]) => name + " " + yes(ok)).join("、") :
      "本次使用固定的两套长期检索记录，未重新提取 1,000 轮历史，也未重跑 Langfuse 全链路冒烟。可用扩展模式单独验证这些环境依赖。",
  ];
  const cases = ["# 逐条复核", "[回到报告](report.md)", ...checks.map(c => [
    "## " + c.id + " · 第 " + c.round + " 次 · " + yes(c.passed),
    c.category + " / " + c.group + "　首字 " + num(c.firstMs, 0) + " ms，整轮 " + num(c.totalMs, 0) +
      " ms。前台输入 / 其中缓存 / 输出 " + [c.usage.input, c.usage.cached, c.usage.output].map(v => num(v, 0)).join(" / ") + " tokens。",
    "用户" + details(c.input), "预期为 " + clean(c.goal), "本次工具调用为 " + clean(describeCalls(c.path, c.partial)),
    ...((c.tools ?? []).map((t, i) => "<details><summary>工具参数与回执 · " + clean(t.toolName) + "</summary>\n" +
      details(JSON.stringify(t.input) + "\n" + (c.results?.[i] ?? "缺少回执")) + "\n</details>")),
    (c.systemFallback ? "回答（系统空查模板）" : "回答") + details(c.answer ?? "未返回"),
    ...(c.workers ?? []).map(w => "后台任务 " + w.status + "，" + w.steps + " 步" + details(w.summary ?? "未交付")), "程序检查结果为 " + clean(c.issues.join("、") || "通过"),
    ...c.queries.map(q => "检索词 " + num(q.score, 2) + " · " + clean(q.reason)),
    "裁判 " + num(c.score, 2) + " · " + clean(c.reason),
  ].join("\n\n")), "## 主题与压缩逐项记录", ...judgments.filter(j => !["MemoryQA", "Delivery"].includes(j.kind))
    .map(j => "### " + j.key + " · " + yes(j.passed) + " · " + num(j.score, 2) + details(j.actual) + clean(j.reason)),
    "## 程序回归清单", regression.names.map(n => "- " + clean(n)).join("\n")];
  await Bun.write(dir + "/report.md", report.join("\n\n") + "\n");
  await Bun.write(dir + "/cases.md", cases.join("\n\n") + "\n");
  await Bun.write(dir + "/metrics.json", JSON.stringify({ ...s, blockers, passed: unblocked }, null, 2));
  await Bun.write(dir + "/reviews.json", JSON.stringify({ edition: cfg.edition, checks, judgments }, null, 2));
  console.log("首次作答", share(s.initial), "三次全过", share(s.stable.all), "报告", dir + "/report.md");
  if (!unblocked) console.warn("未达门槛", blockers.join("、"));
}
