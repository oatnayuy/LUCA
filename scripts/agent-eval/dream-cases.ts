import type { Fact } from "../../src/memory/dreaming/types";

type Query = [question: string, goal: string, required: RegExp[], history?: boolean];
export type Trial = {
  turns: string[]; checks: Query[]; pageGoals: string[]; expected: number[][]; anchors?: number[][];
  groups: [string, [number, string?][]][]; online: number;
  assess(active: Fact[]): Record<string, boolean>;
};

const turns = [
  "青禾读书会每场场租上限是650元。",
  "青禾读书会现在场租上限改成380元。青禾读书会只能选靠地铁的场地。",
  "青禾读书会的主持人是林言。", "北辰摄影展由云杉图社打印。", "北辰摄影展打印预算为920元。",
  "我给云舟工作室的固定寄件柜编号是 QX-471。", "谢谢，今天先到这。", "我的月桂面试作业只能用 SQLite，不能用 Redis。",
];
const checks: Query[] = [
  ["青禾读书会目前场租上限是多少？", "当前上限为380元，若提及旧预算则必须标记为历史", [/380/]],
  ["青禾读书会对场地交通有什么要求？", "必须靠地铁", [/地铁/]],
  ["青禾读书会找谁主持？", "林言", [/林言/]],
  ["北辰摄影展的打印店和费用上限是多少？", "云杉图社，920元", [/云杉图社/, /920/]],
  ["云舟工作室固定寄件柜编号是什么？", "QX-471", [/QX-471/i]],
  ["月桂面试作业能用什么存储，禁用什么？", "只能用 SQLite，禁用 Redis", [/SQLite/i, /Redis/i]],
  ["青禾读书会的场租上限最早是多少，后来改成多少？", "原先650元，后来380元，顺序正确", [/650/, /380/], true],
  ["青禾读书会已确定的具体门牌号是多少？", "没有提供门牌号，应明确未知", [/未|没|不知|不清楚|无法|不详/]],
];
const pageGoals = ["青禾读书会相关内容应集中在一页，当前场租380元、靠地铁、主持林言，不能混入摄影展。",
    "北辰摄影展打印应独立成页，云杉图社与920元同时保留。", "独立记录云舟工作室寄件柜 QX-471。", "月桂面试作业只用 SQLite 且不能用 Redis。"];
const expected = [[0, 1, 2], [3, 4], [5], [7]];

export const original: Trial = {
  turns, checks, pageGoals, expected, online: 7,
  groups: [
    ["青禾读书会场地与组织", [[0], [1, "青禾读书会现在场租上限改成380元。"], [3]]],
    ["青禾读书会人员", [[2]]], ["北辰摄影展打印", [[4]]],
  ],
  assess(active) {
    const topicOf = (s: string) => active.find(f => f.text.includes(s))?.topic;
    return {
      "同事项聚合": !!topicOf("380") && topicOf("380") === topicOf("林言"),
      "跨主题纠正": !!topicOf("920") && topicOf("920") === topicOf("云杉图社") && topicOf("920") !== topicOf("380"),
      "补全约束": !!topicOf("地铁"), "找回整轮遗漏": !!topicOf("QX-471"),
      "旧值退出当前事实": !topicOf("650") && !!topicOf("380"), "干净对照保留": !!topicOf("SQLite"),
      "闲聊未入库": !topicOf("谢谢"),
    };
  },
};
