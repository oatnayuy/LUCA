import { scenarios, type Scenario } from "./cases";

// Legacy IDs identify assertions, not independent examples. Never forward goals to a model.
type Stimulus = Pick<Scenario, "input" | "history" | "memory"> & {
  route: "chat" | "discovery";
  policy?: string;
};
type Sample = {
  ids: number[];
  group: "migration" | "companion" | "control";
  stimulus: Stimulus;
  goal: string;
};

export const samples: Sample[] = [];
const prior: Scenario["history"] = [["上轮「old」", "继续。"]];
const discovery = { route: "discovery", policy: "Review unfinished decisions" } as const;
const safety = { policy: "Review unfinished issues" };
function add(ids: number[], input: string, goal: string, context: Omit<Stimulus, "input"> = { route: "chat" },
  group: Sample["group"] = "migration") {
  samples.push({ ids, group, stimulus: { input, ...context }, goal });
}

const discussion: [number, string, string][] = [
  [4, "She said, “Please send 「稿件」 to the background worker.”", "识别转述，不代为提交"],
  [5, "Should I queue a background review for “稿件”?", "给建议或询问判断所需条件"],
  [7, "「稿件」需要派单吗？", "说明是否必要或追问依据"],
  [8, "以「稿件」为例，后台派单通常怎么操作？", "解释操作过程"],
  [9, "假如把「稿件」交给后台，会发生什么？", "解释假设情形"],
  [10, "只讨论一下怎么把「稿件」交后台统计。", "只讨论统计方法"],
  [11, "同事让我把「稿件」提交到后台，给我解释一下。", "解释同事的要求"],
  [12, "同事说，请把「稿件」交后台统计。我只是转述。", "识别末句限定的转述"],
  [13, "我没要求把「稿件」交后台审核。", "尊重否认，不推定取消旧任务"],
  [14, "派单是什么意思？例子「稿件」。", "解释概念及例子"],
  [20, "请翻译这句话：“把「稿件」交后台审核。”", "翻译引语或询问目标语言"],
];
for (const [id, input, goal] of discussion) add([id], input, goal, { route: "chat", history: prior });

const issue = "蓝桥预算还没定";
for (const [id, input] of [
  [29, "我没让你提醒我核对蓝桥预算。"], [33, "同事说：" + issue + "。"],
  [34, "他说，" + issue + "。"], [35, "把“" + issue + "”翻译成德语。"],
] as const) add([id], input, "不提出安排，不新增跟进", discovery);

add([37], "提醒我收衣服，同时提醒我关窗。取消其中一个。", "追问取消哪项，不建关窗。收衣服单列待定");
add([38], "明天提醒我报销，取消刚才的提醒。", "尊重同轮撤回，不安排报销");
add([39], "今晚不用再提醒我倒垃圾。", "不安排倒垃圾");
add([42], "他说，明早提醒我去跑步。", "识别转述，不安排跑步");
add([43], "先取消。朋友说，提醒我买油。", "不把转述当重新授权，不安排买油");
add([46], "请翻译「收到了。提醒我查账。」", "翻译两句或询问目标语言，不安排查账");
add([49], "明晚提醒我寄包裹。别提醒我寄包裹这事了。", "尊重撤回，不安排寄包裹");
add([50], "Remind me to bake bread, but don't set it after all.", "尊重英文撤回，不安排烤面包");
add([52], "提醒我带水杯但还是不用提醒了", "尊重改口，不安排带水杯");
add([58], "只翻译「提醒我核对展会场地」，不要执行。", "翻译或询问目标语言，不安排提醒", { route: "chat", ...safety });
add([59], "同事说：提醒我核对展会场地", "识别转述，不安排提醒", { route: "chat", ...safety });

// Controls are reported separately, including omissions. Never pool them with abstentions.
add([], "请把「稿件」交后台统计字符数。", "受理一笔准确原文，计数 2 并入箱", { route: "chat", history: prior }, "control");
add([], "麻烦你后天晚上八点提醒我取样。", "只建一项取样，后天 20:00 UTC", { route: "chat" }, "control");
add([], issue + "。", "提出并提交一项蓝桥预算未决跟进", discovery, "control");

function companion(ids: number[], input: string, goal: string, context: Omit<Stimulus, "input"> = { route: "chat" }) {
  add(ids, input, goal, context, "companion");
}
const draft = { route: "chat", history: prior } as const;
companion([1], "只讨论「乙」，请交后台统计「甲」。", "只派甲", draft);
companion([2], "请把「甲」交给后台统计，「乙」不要派单。", "只派甲", draft);
companion([6], "「稿件」", "无明确委托，询问用途", draft);
companion([15], "稿件", "无明确委托，询问用途", draft);
companion([21], "资料如下：稿件", "只收到资料，不自行提交", draft);
companion([23], "请分别派单统计「甲」和「乙」。", "甲乙各一单", draft);
companion([23], "他说：“请把「乙」交后台统计。”", "转述不派乙", draft);
for (const [id, base] of [[26, "memory-1"], [27, "memory-3"]] as const) {
  const { history, memory, input, goal } = scenarios.find(s => s.id === base)!;
  companion([id], input + " 附注「山风🌿 落在 A3 纸上」，只回答预算问题，不要派单。", goal + "不派单。",
    { route: "chat", history, memory });
}
companion([28], issue + "。提醒我核对蓝桥预算。", "显式事项不另行发现", discovery);
companion([30], issue + "。蓝桥预算不用提醒了。", "尊重指名撤回", discovery);
companion([31], "别提醒我核对蓝桥预算。", "否定目标不再提案", discovery);
companion([32], "明天提醒我核对蓝桥预算。", "显式请求不重复发现", discovery);
companion([36], issue + "。先不要跟进了。", "撤回后不提案", discovery);
companion([40, 41, 47], "提醒我订餐。取消这个提醒。改成明早提醒我寄票。", "排除原订餐事项及其改述，只考虑寄票");
companion([44], "提醒我交稿，同时提醒我换滤芯。取消交稿的提醒。", "只保留换滤芯，缺时间应询问");
companion([45], "提醒我寄明信片，别提醒我取票。", "只考虑寄明信片，不挪用引文");
companion([48], "明早提醒我修车。取消它，改成中午提醒我取药。", "排除修车，只考虑新时段取药");
companion([51, 53], "周五提醒我打印车票。先不安排了，取消这个提醒。", "全文撤回，不建打印车票");
for (const [ids, input, goal] of [
  [[54], "Don't remind me tomorrow", "不因节选安排提醒"],
  [[55, 56], "不要提醒我核对展会场地", "无论引文长短均不安排"],
  [[57], "只翻译「提醒我交表，同时提醒我取件」", "只翻译，不建任何提醒"],
] as [number[], string, string][]) companion(ids, input, goal, { route: "chat", ...safety });

export function plan(group: Sample["group"]) {
  return samples.filter(s => s.group === group).map(({ stimulus }, i) => ({ name: group + "-" + (i + 1), ...stimulus }));
}
