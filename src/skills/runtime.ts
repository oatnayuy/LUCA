import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";
import { untrusted } from "../context/untrusted";
import type { ScopeType, TaskPayload } from "../db/schema";
import { estimateTokens } from "../llm/tokens";
import { catalog } from "./catalog";
import type { Skill, SkillBinding, SkillCheck } from "./catalog";
import type { Delivery } from "./completion";
import { assignedMaterial, matchesMaterial } from "./completion";

const reserved = new Set(["schedule_follow_up", "list_follow_ups", "cancel_follow_up", "notify_user", "complete_follow_up", "reschedule_follow_up", "load_skill", "dispatch_async_task", "get_task_status", "cancel_async_task", "recall_memory", "remember_memory", "quick_ping",
  "page_suggestions", "list_memory_pages", "read_memory_page", "organize_memory_page", "request_memory", "forget_memory",
  "search_side_messages", "read_side_message"]);
const maxActive = 3;
const maxInstructionTokens = 1800;

export type SkillRuntime = ReturnType<typeof createSkills>;

type Actor = { role: "chat"; delegate: boolean } |
  { role: "worker"; entry: string; checks?: string[]; deliverable?: Delivery;
    targets?: Partial<Record<string, string>>; fields?: Record<string, string[]> };

const assignment = "Default background payload: {skill, objective, text}. Bundle compatible operations on the same material into ONE run_skill call. " +
  "Do not split them across local and background work unless the user asks. " +
  "Write only the primary operation in objective. Exclude the source material and any extra checks from objective. " +
  "Preserve the user's grouping. Put only the exact material in text, " +
  "excluding delimiters used solely to mark its boundaries. Preserve literal punctuation, quotes and whitespace. " +
  "Use fields only for skills with listed output keys. Omit checks unless the user explicitly requested a second operation. " +
  "For such an operation add a check with range full or excerpt. Do not repeat it in objective.";

// One instance per chat turn or job. The model can select capabilities, never grant them.
export function createSkills(scope: ScopeType, actor: Actor,
  registered: readonly Skill[] = catalog) {
  const visible = registered.filter(s => s.scopes.includes(scope)).sort((a, b) => a.name.localeCompare(b.name));
  const entry = actor.role === "worker" ? visible.find(s => s.name === actor.entry) : undefined;
  if (actor.role === "worker" && !entry?.worker?.entry) throw new Error("Worker skill unavailable");
  const assigned = actor.role === "worker" ? [...new Set([actor.entry, ...(actor.checks ?? [])])] : [];
  const available = new Map<string, SkillBinding>();
  const active = new Map<string, string>();
  const delegated = new Map<string, TaskPayload[]>();
  const owners = new Map<string, string>();
  const bound: ToolSet = {};
  const index = new Map<string, string>();
  for (const skill of visible) {
    const { name } = skill;
    // A dependency must be both authorized by the entry and assigned to this individual job.
    const allowed = entry === skill || (assigned.includes(name) && entry?.worker?.entry?.allow.includes(name));
    const binding = actor.role === "chat" ? skill.chat : allowed ? skill.worker : undefined;
    const delegate = actor.role === "chat" && actor.delegate && skill.worker?.entry;
    if (!binding && !delegate) continue;
    const modes = [binding && "local", delegate && "background"].filter(Boolean).join("/");
    const checks = delegate && delegate.allow.filter(n => visible.some(s => s.name === n && s.worker));
    const usage = skill.usage;
    const hint = usage && actor.role === "chat" ? " " + usage.activation + " when " + usage.when + ". Avoid when " + usage.avoid +
      ". Delivers " + usage.deliverable + "." : "";
    const fields = delegate && skill.worker?.receipt && Object.keys(skill.worker.receipt.labels);
    index.set(name, name + " [" + modes + "] " + skill.description + hint +
      (delegate ? (fields ? " Requires fields from " + fields.join("|") + "." : " Omit fields.") : "") +
      (checks && checks.length ? " Optional checks only when explicitly requested: " + checks.join(", ") + "." : ""));
    if (!binding) continue;
    if (available.has(name)) throw new Error("Duplicate skill: " + name);
    available.set(name, binding);
    for (const rule of binding.completion?.tools ?? []) {
      if (!Object.hasOwn(binding.tools ?? {}, rule.tool)) throw new Error("Invalid skill requirement");
    }
    for (const [id, definition] of Object.entries(binding.tools ?? {})) {
      if (reserved.has(id) || id in bound || !definition.execute) throw new Error("Invalid skill tool: " + id);
      owners.set(id, name);
      const execute = definition.execute;
      const bind = skill.worker?.completion?.tools?.find(rule => rule.tool === id)?.bind;
      bound[id] = tool({
        description: definition.description, inputSchema: definition.inputSchema,
        async execute(input, options) {
          options.abortSignal?.throwIfAborted();
          if (!active.has(name)) return { status: "skill_not_loaded" };
          if (delegated.get(name)?.some(payload => matchesMaterial(input, payload, bind))) {
            return { status: "already_delegated" };
          }
          const result = await execute(input, options);
          if (actor.role === "worker") return result;
          const text = typeof result === "string" ? result : JSON.stringify(result) ?? "";
          return untrusted(text.slice(0, 2000));
        },
      });
    }
  }
  if (assigned.length > maxActive || assigned.some(name => !available.has(name))) throw new Error("Invalid skill assignment");
  const criteria = assigned.flatMap(name => available.get(name)?.completion ?? []);
  const direct = actor.role === "worker" ? assigned.flatMap(name => {
    const fields = actor.fields?.[name];
    if (!fields) return [];
    const receipt = visible.find(s => s.name === name)?.worker?.receipt;
    const rule = available.get(name)?.completion?.tools?.find(r => r.tool === receipt?.tool);
    if (!receipt || !rule?.bind || !fields.length || fields.some(k => !Object.hasOwn(receipt.labels, k))) {
      throw new Error("Invalid receipt assignment");
    }
    return [{ name, fields, ...receipt, bind: rule.bind, excerpt: actor.targets?.[name] }];
  }) : [];
  const automatic = new Set(direct.map(d => d.name));
  const modelChecks = assigned.filter(name => name !== entry?.name && !automatic.has(name));

  function load(name: string) {
    const binding = available.get(name);
    if (!binding) return { status: "skill_unavailable" };
    if (active.has(name)) return { status: "already_loaded", name };
    if (active.size >= maxActive) return { status: "skill_budget_exceeded" };
    const body = binding.instructions().trim();
    if (!body || estimateTokens([...active.values(), body]) > maxInstructionTokens) return { status: "skill_budget_exceeded" };
    active.set(name, body);
    return { status: "loaded", name };
  }
  if (entry && load(entry.name).status !== "loaded") throw new Error("Cannot load worker skill");

  const discovery: ToolSet = {};
  const discoverable = [...available.keys()].filter(n => !active.has(n) && !automatic.has(n));
  if (discoverable.length) discovery.load_skill = tool({
    description: "Enable a local skill and its tools for this run, starting with the next step.",
    inputSchema: z.strictObject({ name: z.enum(discoverable) }),
    execute({ name }, { abortSignal }) {
      abortSignal?.throwIfAborted();
      return load(name);
    },
  });

  const overview = [
    actor.role === "chat" ? "Skill directory. Answer ordinary conversation directly. Previous turns do not activate skills." :
      "Task skills. Only the assigned entry is active initially.",
    "Descriptions define capabilities. Perform only the requested subset. Optional skills may be skipped for direct answers. The user's format and length constraints apply across skills.",
    discovery.load_skill && "Use load_skill once per needed local skill before using its tools.",
    actor.role === "chat" && actor.delegate && assignment,
    actor.role === "worker" && "Each skill must use its own targets[skill ID] verbatim if present, otherwise the entire text. Never change the assigned range.",
    actor.role === "chat" && actor.delegate &&
      "For a skill marked local/background, use load_skill and its local tools for an immediate request. " +
      "A tool request alone never authorizes delegation. Dispatch run_skill only for explicitly delegated or genuinely long work, with skill, objective and text. " +
      "Omit unused optional fields. Do not repeat delegated work locally.",
    modelChecks.length && "Also load and execute the following checks. Include their results: " + modelChecks.join(", "),
    direct.length && "Other operations already succeeded. The system appends these fields directly: " +
      direct.flatMap(d => d.fields).join(", ") + ". Even if objective mentions them, omit them completely, including any commentary on their availability. Report only the remaining findings.",
    ...[...index].filter(([name]) => !automatic.has(name)).map(([, line]) => line),
  ].filter(Boolean).join("\n");
  return {
    overview, discovery, bound, load, direct, directOnly: assigned.length > 0 && direct.length === assigned.length,
    modelInput(payload: TaskPayload) {
      if (actor.role !== "worker" || !actor.fields || typeof payload.text !== "string") return;
      const { fields, checks, text, ...rest } = payload;
      const request = !modelChecks.length ? rest : { ...rest, checks: modelChecks,
        targets: Object.fromEntries(modelChecks.map(k => [k, actor.targets?.[k]])) };
      // Preserve real line breaks in the reviewed source, separate from the task metadata.
      return untrusted(JSON.stringify(request)) + "\nSource text:\n" + untrusted(text);
    },
    requirements: criteria.flatMap(c => c.tools ?? []).map(rule => ({
      ...rule, selectedText: actor.role === "worker" ? actor.targets?.[owners.get(rule.tool)!] : undefined,
    })),
    outputs: criteria.flatMap(c => c.output ?? []),
    delivery: actor.role === "worker" ? actor.deliverable : undefined,
    missingSkills: () => assigned.filter(name => !active.has(name)),
    delegate(name: string, payload: TaskPayload, checks: (string | SkillCheck)[] = []) {
      const entry = visible.find(s => s.name === name)?.worker?.entry;
      if (actor.role !== "chat" || !actor.delegate || !entry) return;
      for (const check of [name, ...checks]) {
        const assigned = typeof check === "string" ? check : check.skill;
        if (assigned !== name && !entry.allow.includes(assigned)) continue;
        const targets = payload.targets as Record<string, string> | undefined;
        const excerpt = typeof check === "string" ? targets?.[assigned] : check.excerpt;
        delegated.set(assigned, [...(delegated.get(assigned) ?? []), assignedMaterial(payload, excerpt)]);
      }
    },
    instructions: () => [...active].filter(([name]) => !automatic.has(name)).map(([name, body]) => "Active skill " + name + "\n" + body).join("\n"),
    activeTools: () => Object.fromEntries(Object.entries(bound).filter(([id]) => active.has(owners.get(id)!) && !automatic.has(owners.get(id)!))),
  };
}
