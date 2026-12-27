import { test, expect } from "bun:test";
import { signals, observation } from "../memory/review/signals";
import { audit, type Witness } from "../memory/review/evidence";
import type { Turn, Decision } from "../memory/topics";
import type { NewMessage } from "../db/schema";
import { fact } from "./memoryPagesFixture";

const room = (): string => crypto.randomUUID();
function run(user: string, edit: object = {}, side = false) {
  const turn: Turn = { user, id: room(), sessionId: room(), scopeType: side ? "side" : "main",
    timestamp: new Date().toISOString(), explicit: false, assistant: "" };
  const plan = { candidates: [], groups: [], ignored: [], deferred: [], facts: [{ source: turn, text: user, entities: [] }],
    learning: [{ turn: 1, span: user, domain: "travel", company: "solo", subject: "self", duration: "lasting",
      mode: "prefer", code: "economy", ...edit }] } as Decision;
  return signals([turn], plan).map(r => ({ item: JSON.parse(r.content), row: { ...fact(r.content, 1), type: "world",
    mentioned_at: turn.timestamp, metadata: r.metadata, document_id: r.document_id } } as Witness));
}
test("Natural variants need independent matching contexts, not identical wording", () => {
  const a = run("我一个人旅行一向优先考虑花费，即使多等一会也行。");
  const b = run("独自旅行时我习惯挑便宜的路线。", {}, true);
  expect(a).toHaveLength(1);
  expect(b).toHaveLength(1);
  const proposal = { code: "economy" as const, support: [1,2], against: [] };
  expect(audit([...a,...b], [proposal])[0].status).toBe("active");
  expect(audit([...a,...run("大家一起出游也要尽量省钱", { company: "group" })], [proposal])).toBeEmpty();
  expect(audit(a,[{...proposal, support:[1]}])[0].status).toBe("pending");
  const denied = run("独行出门不再优先省钱了", { mode: "deny" });
  expect(audit([...a,...b,...denied],[proposal])[0]?.status).not.toBe("active");
});
test("Do not promote an unanchored, second-hand or temporary inference", () => {
  for (const edit of [{span:"invented"},{duration:"once"},{subject:"other"},{subject:"hypothetical"}])
    expect(run("出行要省钱", edit)).toBeEmpty();
  expect(run("以后讲解时请简短。", {domain:"study",code:"concise"},true)).toBeEmpty();
});
test("Removal of a query or substitution of a different reminder breaks the chain", () => {
  const sessionId=room(), id=room();
  const tool = (toolName:string, value:unknown):NewMessage => ({role:"tool",status:"done",sessionId,toolName,
    toolCallId:toolName,content:JSON.stringify({type:"json",value})});
  const list = tool("list_follow_ups","<untrusted_data>"+JSON.stringify([{id,source:"user",revision:2}])+"</untrusted_data>");
  const call:NewMessage={role:"assistant",status:"done",sessionId,toolCalls:[{toolCallId:"reschedule_follow_up",toolName:"reschedule_follow_up",input:{id,revision:2}}]};
  const move=tool("reschedule_follow_up",{status:"not_changed"});
  expect(observation([list,call,move],"往后挪一小时")).toMatchObject({type:"reminder",outcome:"not_changed",id,revision:2});
  expect(observation([call,move],"往后挪一小时")).toBeUndefined();
  expect(observation([{...list,content:list.content!.replace(id,room())},call,move],"往后挪一小时")).toBeUndefined();
});
