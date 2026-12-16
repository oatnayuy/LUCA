import { facts } from "./dream-language-cases";

// Recreate the original online extraction, with fresh IDs. These mappings come from
// the recorded source & topic references, never from the expected answers.
export const sourceTurns = [48, 47, 45, 46, 41, 42, 40, 43, 36, 38, 35, 37, 31, 32, 33, 30, 29, 27, 26, 28, 25, 20, 22, 21, 23, 18, 17, 16, 15, 11, 12, 10, 6, 9, 5, 7, 8, 2, 0, 3, 1, 3];
const topics: [string, string][] = [
  ["离线笔记工具“石榴”", "用户为离线笔记工具命名及数据存储方式的要求。"],
  ["松坡陶艺班上课安排", "用户参加松坡陶艺班的上课时间安排及老师信息。"],
  ["小型演出《远灯》开场曲", "用户正在筹备的小型演出《远灯》及其开场曲选择。"],
  ["雾桥春季手作市集展台预算", "雾桥春季手作市集的展台费用预算安排。"],
  ["小说《铜铃》开篇设定", "用户所写小说《铜铃》的开篇地点与主人公设定。"],
  ["用户母亲喝咖啡加糖习惯", "用户母亲喝咖啡时加糖的习惯。"],
  ["鹿鸣中心录音棚棚号", "用户录音棚所在位置及常用棚号。"],
  ["澄溪骑行租车安排", "澄溪骑行活动的租车与取车安排。"],
  ["无糖咖啡饮用习惯", "用户日常喝咖啡只喝无糖这一偏好。"],
  ["白榆站备用钥匙寄存", "用户备用钥匙在白榆站柜子的寄存信息。"],
  ["雾桥秋季手作市集展台预算与对接人", "雾桥秋季手作市集的展台费用预算及对接负责人安排。"],
  ["小说《铜铃》中的猫橘子", "用户所写小说《铜铃》中名为橘子的猫这一设定。"],
  ["用户家猫柚子的名字", "用户自家猫的名字这一信息。"],
  ["雾桥春季手作市集对接人陈若", "雾桥春季手作市集由陈若负责对接这一安排。"],
];

export function replayGroups<T extends { timestamp: string }>(sources: T[], useSourceTime = false) {
  return topics.map(([title, scope], index) => ({
    id: "topic:" + crypto.randomUUID(), title, scope,
    facts: facts.flatMap(([topic, timestamp, text], i) => topic !== index ? [] : [
      { source: { ...sources[sourceTurns[i]], ...(!useSourceTime && { timestamp }) }, text, entities: [] as string[] },
    ]),
  }));
}
