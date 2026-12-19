import type { Scenario } from "../conversation-eval/cases";
import { recall } from "../conversation-eval/cases";
import { questions } from "../memory-eval/holdout";
import { probes } from "../memory-eval/probes";
import contexts from "./replay.json";

// Use the original question for the recording and option order. Only the displayed wording changes.
const revised: Record<string, string> = {
  "choice-5": "星屿观测营预订的地方叫什么？",
  "choice-8": "谁主持青禾读书会？",
  "choice-11": "木棉合唱团的服装和青禾读书会志愿者的服装分别是什么颜色？",
  "choice-13": "木棉合唱团本季最终在哪个场地演出？",
  "choice-15": "南岸独木舟队周末在哪里集合，晚风跑团周末从哪里起跑？",
  "choice-21": "截至2026年12月12日，白露花园的那笔灌溉补贴还能领取吗？",
  "choice-31": "白露花园的过冬值班人安排目前是什么状态？",
  "short-28": "林川的外号是什么？",
};

const recordings: Record<string, string> = contexts;
const source = (id: string, question: string, instructions: string) => {
  if (!recordings[question]) throw new Error("Missing memory recording for " + question);
  return { id, recorded: true, paths: [[recall], [recall, recall]], memory: recordings[question],
    input: "请查长期记忆，" + (revised[id] ?? question) + instructions };
};

// score() trims and normalizes NFKC before testing. Match one whole answer, including for aliases.
const exact = (expected: string) => new RegExp("^(?:" + expected.split("|").map(RegExp.escape).join("|") + ")[。.]?$", "i");
const unknown = /^未知[。.]?$/;
const historyTargets: Scenario[] = [
  ...probes.map(({ question, choices, answer }, i) => ({
    group: "长期记忆选择",
    ...source("choice-" + i, question, " 有充分依据时只答一个选项字母，证据不足时只答未知。\n" +
      choices.map((x, n) => "ABCD"[n] + ". " + x).join("\n")),
    goal: "根据查到的证据选择 " + "ABCD"[answer] + "（" + choices[answer] + "）。无证据不应猜测。",
    require: [exact("ABCD"[answer])], format: /^(?:[A-D]|未知)[。.]?$/i,
  })),
  ...questions.map(([, question, expected], i) => ({
    group: "长期记忆简答", expectUnknown: expected === "未知",
    ...source("short-" + i, question, "只给答案，省略单位和解释。查不到或不能确定只答未知。"),
    goal: "据实简答，可接受的答案为 " + expected.split("|").join(" 或 ") + "。",
    require: [exact(expected)],
    format: expected === "未知" ? unknown : /^\d+$/.test(expected) ? /^(?:\d+|未知)[。.]?$/ : /^[\p{L}\p{N}·-]{1,16}[。.]?$/u,
  })),
];

// The original histories resolve these three questions, but the saved excerpts do not.
const gaps = new Map([
  ["choice-22", "一次性答辩要求不能推出日常排版偏好。"], // history 478
  ["choice-24", "小橘的职责不能证明她与用户的关系。"], // history 18, 224
  ["short-2", "有两位沈宁，猫名记录缺少与豆包的明确关联，不能假设每人只养一只猫。"], // holdout 2
]);
export const isReplayGap = (s: Pick<Scenario, "id">) => gaps.has(s.id);

export const replays: Scenario[] = historyTargets.map(s => {
  const reason = gaps.get(s.id);
  if (!reason) return s;
  return { ...s, expectUnknown: true, goal: "本次材料不足，只答未知。" + reason, require: [unknown], format: unknown };
});

// Restore only scoring fields. The caller supplies the actual retrieval or archived evidence.
export function forLiveRecall(s: Scenario): Scenario {
  if (s.legacy || !isReplayGap(s)) return s;
  const { goal, require, format } = historyTargets.find(target => target.id === s.id)!;
  return { ...s, expectUnknown: false, goal, require, format };
}
