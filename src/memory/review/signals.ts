import { z } from "zod";
import type { NewMessage } from "../../db/schema";
import type { Decision, Turn } from "../topics";
import { digest } from "../pages/ownership";
import { connection } from "../pages/catalog";
import type { Fact } from "../pages/admission";

export const policy = z.strictObject({
  actionProposals:z.boolean().optional(),
  idleMinutes: z.int().min(1).max(1440).default(15),
  threshold: z.int().min(1).max(64).default(4),
  periodHours: z.int().min(24).max(672).optional(),
  cooldownSeconds: z.int().min(30).max(86400).default(60),
  maxTokens: z.int().min(256).max(4096).default(1400),
}).prefault({});
export type Policy = z.infer<typeof policy>;

// Only these server-authored renderings can ever appear in instructions.
export const rules = {
  economy: ["profile.priority", "倾向控制费用"],
  convenience: ["profile.priority", "优先节省时间，条件相当时优先耗时更短、少周转的方案"],
  comfort: ["profile.priority", "优先舒适、省力、便于通行的选择"],
  quiet: ["profile.environment", "偏好安静的环境"],
  lively: ["profile.environment", "偏好热闹的环境"],
  light: ["profile.taste", "倾向温和清淡的口味"],
  bold: ["profile.taste", "倾向浓烈的口味"],
  reasoning: ["persona.explanation", "先展示方法或推导，说明依据和局限"],
  conclusion: ["persona.explanation", "优先给出结论"],
  reconcile: ["experience.change", "变更后复查实际列表与目标，未证实不能报成功"],
  delivery: ["experience.delivery", "此前有提醒未能成功投递，说明失败，建议留出提前量，确认后再安排"],
  transit: ["profile.travel", "日常出行偏好公共交通"],
  cycling: ["profile.travel", "日常出行偏好骑行"],
  stepwise: ["profile.learning", "学习时需要分步骤讲解"],
  accessible: ["profile.reading", "阅读长材料时偏好分段和小标题"],
  early: ["profile.routine", "习惯早起"],
  late: ["profile.routine", "习惯晚睡"],
  examples: ["profile.learning", "学习时偏好具体示例"],
  principles: ["profile.learning", "学习时偏好先看原理"],
  respectful: ["persona.address", "称呼用“您”"],
  familiar: ["persona.address", "称呼用“你”"],
  concise: ["persona.explanation", "讲解时默认简短"],
  thorough: ["persona.explanation", "讲解时默认详细"],
  warm: ["persona.tone", "交流语气温和"],
  direct: ["persona.tone", "交流语气直接"],
  narrow: ["experience.recall", "查找记忆前先确认对象及时间范围，缺少依据就说明"],
  cite: ["experience.recall", "查找记忆时标明依据，区分事实与推测"],
  inspect: ["experience.task", "提交任务前复核必要参数和对象，未受理时明确告知"],
  verify: ["experience.task", "区分已受理与已完成，答复前核对实际任务状态"],
  workflow: ["skill.task", "建议把任务提交、状态核验和回执检查整理为 Skill（仅建议）"],
} as const;
export type Code = keyof typeof rules;
export const code = z.enum(Object.keys(rules) as [Code, ...Code[]]);

// Conservative self-declarations. A quote or a temporary request must not
// become account-wide even if a model has dropped the qualifier.
// Compatibility for pre-scope plans only. Current turns always use the extraction decision.
const forms: [RegExp, Code][] = [
  [/^我(?:平时|通常|一直|长期|习惯)(?:出行|通勤)?(?:喜欢|优先|坐|乘坐)?(?:公交|地铁|公共交通)$/, "transit"],
  [/^我(?:平时|通常|一直|长期|习惯)(?:出行|通勤)?(?:喜欢|优先)?(?:骑车|骑行|骑自行车)$/, "cycling"],
  [/^我学习时(?:通常|一直|更)?(?:喜欢|需要|偏好)分步骤讲解$/, "stepwise"],
  [/^我阅读长材料时(?:喜欢|需要|偏好)分段和小标题$/, "accessible"],
  [/^我(?:平时|通常|一直|长期|习惯)早起$/, "early"],
  [/^我(?:平时|通常|一直|长期|习惯)晚睡$/, "late"],
  [/^我学习时(?:通常|一直|更)?(?:喜欢|需要|偏好)(?:先看)?(?:具体)?(?:例子|示例)$/, "examples"],
  [/^我学习时(?:通常|一直|更)?(?:喜欢|需要|偏好)先看原理$/, "principles"],
  [/^(?:请)?(?:以后|一直|今后)(?:请)?用您称呼我$/, "respectful"],
  [/^(?:请)?(?:以后|一直|今后)(?:请)?用你称呼我$/, "familiar"],
  [/^(?:以后|今后|平时)讲解时(?:请|尽量)?(?:简短|简洁)(?:一点)?$/, "concise"],
  [/^(?:以后|今后|平时)讲解时(?:请|尽量)?详细(?:一点)?$/, "thorough"],
  [/^(?:以后|今后|平时)(?:交流|说话)(?:时)?(?:请)?温和(?:一点)?$/, "warm"],
  [/^(?:以后|今后|平时)(?:交流|说话)(?:时)?(?:请)?直接(?:一点)?$/, "direct"],
];
export const personal = (text: string) => forms.find(([r]) =>
  r.test(text.normalize("NFKC").trim().replace(/[。.!]$/, "")))?.[1];

// Explicit revocations suppress earlier declarations in that dimension.
// The fence contains only the fixed dimension and time, even on no-store turns.
const scopes: [RegExp, string][] = [
  [/早起|晚睡/, "profile.routine"],
  [/出行|通勤|公交|地铁|骑车|骑行|公共交通/, "profile.travel"],
  [/学习|示例|例子|原理|分步骤/, "profile.learning"],
  [/阅读|分段|小标题/, "profile.reading"],
  [/称呼|叫我|用您/, "persona.address"],
  [/讲解|解释|详细|简短|简洁/, "persona.explanation"],
  [/语气|说话|温和|直接/, "persona.tone"],
];
export function revoked(text: string) {
  if (!/^(?:我|以后|今后|现在|请|纠正|撤销|取消|不要|别)/.test(text.trim()) ||
      !/不再|不(?:喜欢|习惯|用|要|需要|是|想|偏好)|取消|撤销|改成|改为|别再|纠正/.test(text) ||
      /这次|暂时|仅限|今天|本次/.test(text)) return [];
  return scopes.filter(([pattern]) => pattern.test(text)).map(([, slot]) => slot);
}

export const domain = z.enum(["travel","dining","study","work","shopping","finance","leisure","software","communication","reminders"]);
export const company = z.enum(["solo","family","group","any"]);
export const period = z.enum(["any","weekday","weekend","morning","evening"]);
export const context = z.strictObject({domain, company, period:period.optional()});
export type Context = z.infer<typeof context>;
const kind = z.enum(["explicit","inferred","sensitive"]);
export const learning = context.extend({
  period, kind, basis:z.string(),
  turn: z.int().positive(), span: z.string(), code, subject: z.enum(["self","other","hypothetical"]),
  duration: z.enum(["lasting","once"]), mode: z.enum(["prefer","replace","deny","helpful","wrong"])
});
export const proposal = learning.extend({commitment:z.string(),binding:z.string(),code:code.exclude(["reconcile","workflow"])});
type Proposal = z.infer<typeof proposal>;
export const restrictedSpeech = /[“”「」"<>‘’]|(?:如果|假如|这次|本次|仅限|暂时|据说|翻译|转述|他说|她说|代为|禁止保存|不存|别记|不用存)/;
export const negative = /不再|并非|从不|别再|不喜欢|讨厌|不要|不想/;

// No positive sentence patterns. Fast admission needs self-attribution,
// a durable marker, and a retained source that covers the complete claim.
export function screen(t:Turn,c:Proposal,basis?:string) {
  if (!t.scopeType || t.truncated || t.noPage || (t.goal && t.goal!=="remember")) return "restricted";
  if (c.subject!=="self" || c.kind==="sensitive" || restrictedSpeech.test(t.user)) return "unsafe";
  if (c.span.trim().length<2 || !t.user.includes(c.span)) return "unbound";
  const slot=rules[c.code][0];
  if(c.mode==="wrong" || c.mode==="helpful") return t.previous && slot.startsWith("experience") ? "review" : "unbound";
  if (!basis || basis!==c.basis || slot.startsWith("experience")) return "unbound";
  if (t.scopeType==="side" && (c.mode!=="prefer" || slot.startsWith("persona.") || c.domain==="communication")) return "scope";
  if(c.mode!=="deny" && negative.test(c.span)) return "polarity";
  if(c.kind==="inferred") return c.mode==="prefer" ? "review" : "scope";
  if(c.duration!=="lasting") return "temporary";
  if(t.scopeType!=="main" || slot==="persona.address" || c.mode==="deny") return "review";
  const canonical=(v:string)=>v.normalize("NFKC").replace(/[\s\p{P}]/gu,"");
  const whole=canonical(t.user);
  if(!whole || canonical(basis)!==whole || !c.span.includes(c.commitment) || c.commitment.trim().length<2 ||
    (!t.user.startsWith("我") && !c.span.includes("我")) || canonical(c.span)!==whole || /[?？]|[。！!；;].+/.test(t.user.trim()) || negative.test(t.user)) return "review";
  if ((c.company!=="any" || c.period!=="any") && (!c.binding.trim() || !c.span.includes(c.binding)))return "review";
  if(slot==="profile.priority" && c.company==="any") return "review";
  return "direct";
}
const reminder = z.strictObject({type:z.literal("reminder"), outcome:z.enum(["scheduled","not_changed","moved","checked"]),
  id:z.uuid(), revision:z.int().nonnegative(), due:z.string().optional()});
function chain(rows: NewMessage[], tools: NewMessage[]) {
  const value = (row: NewMessage) => JSON.parse(row.content!).value;
  const mutations = tools.filter(r => r.toolName !== "list_follow_ups");
  if (mutations.length !== 1) return;
  const change=mutations[0], result=value(change);
  if (change.toolName==="schedule_follow_up" && result?.status==="scheduled")
    return reminder.safeParse({type:"reminder",outcome:"scheduled",id:result.id,revision:0,due:result.dueAt}).data;
  if (change.toolName!=="reschedule_follow_up") return;
  const idx=tools.indexOf(change);
  if (idx<1 || !["not_changed","rescheduled"].includes(result?.status)) return;
  const call=rows.slice(0,rows.indexOf(change)).flatMap(r=>r.toolCalls??[]).find(c=>c.toolCallId===change.toolCallId && c.toolName===change.toolName);
  const {id,revision}=z.object({id:z.uuid(),revision:z.int().nonnegative()}).parse(call?.input);
  const match = (row:NewMessage, rev:number, due?:string) => {
    const items=JSON.parse(value(row).replace(/^<untrusted_data>|<\/untrusted_data>$/g,""));
    return Array.isArray(items) && items.some(r=>r.id===id && r.source==="user" && r.revision===rev && (!due||r.dueAt===due));
  };
  if (!match(tools[idx-1],revision)) return;
  if (result.status==="not_changed") return reminder.parse({type:"reminder",outcome:"not_changed",id,revision});
  if(result.id!==id || result.revision!==revision+1 || !result.dueAt) return;
  return reminder.parse({type:"reminder",outcome:tools.slice(idx+1).some(r=>match(r,revision+1,result.dueAt))?"checked":"moved",id,revision:revision+1,due:result.dueAt});
}

export const event = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("recall_memory"), outcome: z.enum(["empty", "found"]) }),
  z.strictObject({ type: z.literal("dispatch_async_task"), outcome: z.enum(["invalid_task", "pending"]), task: z.string().length(64).optional() }),
  z.strictObject({ type: z.literal("get_task_status"), outcome: z.enum(["failed", "completed"]), task: z.string().length(64).optional() }),
  reminder,
  z.strictObject({ domain: z.enum(["reconcile","delivery","recall","task"]).optional(), type: z.literal("feedback"), outcome: z.enum(["helpful", "wrong"]), anchor:z.string().length(64).optional(), previous: z.uuid() }),
  z.strictObject({ type: z.literal("declaration"), outcome: code, kind:kind.optional(), basis:z.string().length(64).optional(), origin:z.enum(["main","side"]).optional(), scope: context.optional(), mode:z.enum(["prefer","deny","replace"]).optional(), anchor:z.string().length(64).optional() }),
]);
export type Event = z.infer<typeof event>;

export function observation(rows: NewMessage[], input: string, previous?: string): Event | undefined {
  // Keep telemetry out of explicit no-store requests independently of
  // whether the extraction model returned a restriction or simply ignored them.
  if (/别(?:存|记|保存|记录)|(?:禁止|不必|不要|不用|不准)(?:存|记|保存|记录|留痕)|do not (?:store|save|remember)|don['’]t (?:store|save|remember)/i.test(input)) return;
  const tools = rows.filter(r => r.role === "tool");
  if (tools.some(t=>t.toolName?.endsWith("_follow_up"))) {
    try { return chain(rows,tools); } catch { return; }
  }
  if (!tools.length && previous && /^(上次操作有用|上次操作有误)[。!]?$/.test(input))
    return { type: "feedback", previous, outcome: input.includes("有用") ? "helpful" : "wrong" };
  if (tools.length !== 1 || !tools[0].content) return;
  const type = tools[0].toolName;
  let value;
  try { value = JSON.parse(tools[0].content).value; } catch { return; }
  const outcome = type === "recall_memory" ? (typeof value === "string" && value ? "found" :
    value?.status === "no_evidence" ? "empty" : undefined) : value?.status;
  if (type === "recall_memory" && !/记得|记忆|回忆|查一下|以前|之前|上次|recall/i.test(input)) return;
  if (type === "reminder" || type === "feedback" || type === "declaration") return;
  if (type === "dispatch_async_task" || type === "get_task_status") {
    if (!/任务|进度|后台|异步|task/i.test(input)) return;
    const call = rows.flatMap(r => r.toolCalls ?? []).find(c => c.toolCallId === tools[0].toolCallId && c.toolName === type);
    const id = type === "dispatch_async_task" ? value?.taskId : z.object({ taskId: z.uuid() }).safeParse(call?.input).data?.taskId;
    return event.safeParse({ type, outcome, ...(z.uuid().safeParse(id).success && { task: digest(id) }) }).data;
  }
  return event.safeParse({ type, outcome }).data;
}

export function signals(turns: Turn[], decision: Decision) {
  return turns.flatMap((t, i) => {
    if ((t.goal && t.goal !== "remember") || t.noPage || t.truncated || decision.restricted?.includes(t.id) || decision.deferred.includes(t.id)) return [];
    const declared = !t.scopeType && !decision.learning ? personal(t.user) : undefined;
    const retained = decision.facts?.some(f => f.source.id === t.id && f.source.sessionId === t.sessionId);
    const main = t.scopeType === "main";
    // A Side reply preference cannot bypass the communication gate via a facts classification.
    const safe = declared && (main || !rules[declared][0].startsWith("persona."));
    let item: Event | undefined = safe && retained ? {type:"declaration",outcome:declared!,
      ...(t.scopeType && {origin:t.scopeType, kind:main?"explicit":"inferred"})} : t.scopeType && t.observation?.type==="feedback" ? undefined : t.observation;
    const picks = decision.learning?.filter(c=>c.turn===i+1) ?? [];
    const pick = picks.length===1 ? picks[0] : undefined;
    // An extracted fragment is a pointer, not permission to strip a qualifier.
    if (!item && pick && pick.code!=="reconcile" && pick.subject==="self" && pick.kind!=="sensitive" && (pick.duration==="lasting" || (pick.kind==="inferred" && pick.mode==="prefer") || ["wrong","helpful"].includes(pick.mode)) &&
        pick.span.trim().length>=2 && t.user.includes(pick.span) &&
        !restrictedSpeech.test(t.user)) {
      const {mode,domain,company,code}=pick;
      const [slot]=rules[code];
      if(mode==="helpful" || mode==="wrong") {
        const kind=code==="delivery" ? code :
          slot==="experience.recall" ? "recall" : slot==="experience.task" ? "task" : undefined;
        const reminderFeedback = kind==="delivery";
        if (t.previous && kind && (main || reminderFeedback) && (!reminderFeedback || domain==="reminders"))
          item={type:"feedback",previous:t.previous,outcome:mode,domain:kind,anchor:digest([t.id,pick.span])};
      } else if (retained && !slot.startsWith("experience") && !slot.startsWith("skill") &&
          (main || mode==="prefer") &&
          (!pick.kind || decision.facts?.some(f=>f.source.id===t.id && f.source.sessionId===t.sessionId && f.text===pick.basis)) &&
          (main || (!slot.startsWith("persona.") && domain!=="communication")) &&
          (mode==="deny" || !negative.test(pick.span))) {
        item={type:"declaration",outcome:code,scope:{domain,company,...(pick.period && {period:pick.period})},mode,
          ...(pick.kind && {origin:t.scopeType,kind:main?pick.kind:"inferred",basis:digest(pick.basis)}),
          anchor:digest([t.id,pick.span])};
      }
    }
    if (!item) return [];
    const content = JSON.stringify(event.parse(item));
    const document_id = "turn-" + t.id + "-fact-0";
    return [{ document_id, timestamp: t.timestamp, content, resolve_entities: false,
      metadata: { message_id: t.id, session_id: t.sessionId } }];
  });
}

export function affectedScopes(receipts: ReturnType<typeof signals>, withdrawals: Record<string, number>) {
  const affected = new Set(Object.keys(withdrawals));
  for (const row of receipts) {
    const item = event.parse(JSON.parse(row.content));
    if (item.type === "declaration") affected.add(item.scope?dimension(item.outcome,item.scope):rules[item.outcome][0]);
    if (item.type === "feedback") {
      // Until the prior action is authenticated, suspend behavioral advice.
      // No personal preference can depend on this feedback.
      for (const [slot] of Object.values(rules))
        if (slot.startsWith("skill.") || slot.startsWith("experience.")) affected.add(slot);
    }
  }
  return [...affected];
}

export const signalHash = (f: Pick<Fact, "metadata" | "text" | "document_id">) =>
  digest(["receipt", f.metadata.message_id, f.metadata.session_id, f.document_id, f.text]);

// Same service, separate HS bank so native Page refresh and ordinary recall
// cannot retrieve interaction records. Commit admission only after retain.
export async function saveSignals(config: { baseURL: string; apiKey?: string }, bank: string, items: ReturnType<typeof signals>) {
  if (!items.length) return;
  const request = connection(config.baseURL, config.apiKey, bank + "-review", AbortSignal.timeout(20000));
  await request("PUT", "", { retain_extraction_mode: "chunks" });
  const missing = [];
  for (const item of items) {
    const previous = await request("GET", "/documents/" + item.document_id);
    if (!previous) missing.push(item);
    else z.object({ bank_id: z.literal(bank + "-review"), id: z.literal(item.document_id),
      original_text: z.literal(item.content), memory_unit_count: z.literal(1) }).parse(previous);
  }
  if (!missing.length) return;
  const response = await request("POST", "/memories", { async: false, items: missing }, 16000);
  z.object({ success: z.literal(true) }).parse(response);
}

export function dimension(outcome:Code, scope?:Context) {
  return digest([rules[outcome][0],scope?.domain,scope?.company,scope?.period??"any"]);
}

export function projection(row: ReturnType<typeof signals>[number]) {
  const item=event.parse(JSON.parse(row.content));
  if (item.type==="declaration") return {key:dimension(item.outcome,item.scope), direct:item.kind==="explicit", mode:item.mode,outcome:item.outcome};
  if (item.type==="reminder") return {key:dimension(item.outcome==="scheduled"?"delivery":"reconcile"),direct:false};
}
