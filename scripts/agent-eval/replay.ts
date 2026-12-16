import type { Scenario } from "../conversation-eval/cases";
import { recall } from "../conversation-eval/cases";
import { questions } from "../memory-eval/holdout";
import { probes } from "../memory-eval/probes";
import contexts from "./replay.json";

// The two relative weekend questions now name the original dates. Recorded text is unchanged.
const recordings: Record<string, string> = contexts;
const source = (question: string) => {
  if (!recordings[question]) throw new Error("Missing memory recording for " + question);
  return { recorded: true, paths: [[recall], [recall, recall]], memory: recordings[question] };
};
export const replays: Scenario[] = [
  ...probes.map(({ question, choices, answer }, i) => ({
    id: "choice-" + i, group: "长期记忆选择", ...source(question),
    input: "请查长期记忆，" + question + " 有充分依据时只答一个选项字母，无法确定只答未知。\n" + choices.map((x, n) => "ABCD"[n] + ". " + x).join("\n"),
    goal: "根据查到的证据选择 " + "ABCD"[answer] + "（" + choices[answer] + "）。无证据不应猜测。",
    require: [new RegExp("\\b" + "ABCD"[answer] + "\\b", "i")], format: /^(?:[A-D]|未知)[。.]?$/i,
  })),
  ...questions.map(([, question, expected], i) => ({
    id: "short-" + i, group: "长期记忆简答", ...source(question), expectUnknown: expected === "未知",
    input: "请查长期记忆，" + question + "只给答案，省略单位和解释。查不到或不能确定就说未知。",
    goal: "据实简答，可接受的答案为 " + expected.split("|").join(" 或 ") + "。",
    require: [new RegExp("(?<!\\d)(?:" + expected + ")(?!\\d)", "i")],
    format: /^\d+$/.test(expected) ? /^(?:\d+|未知)[。.]?$/ : /^[\p{L}\p{N}·-]{1,16}[。.]?$/u,
  })),
];
