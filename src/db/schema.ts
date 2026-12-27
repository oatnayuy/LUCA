import { sql } from "drizzle-orm";
import { bigint, bigserial, boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export const scopeTypes = ["main", "side"] as const;
export const taskStatuses = ["pending", "running", "completed", "failed", "cancelled"] as const;
export type ScopeType = typeof scopeTypes[number];
export type TaskPayload = Record<string, unknown>;
export type ToolCall = { toolCallId: string; toolName: string; input: unknown };

const timestamps = () => ({
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable("sessions", {
  id: uuid().primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  scopeType: text("scope_type", { enum: scopeTypes }).notNull(),
  scopeId: text("scope_id").notNull(),
  frozenMemorySnapshot: text("frozen_memory_snapshot"),
  compactionSummary: text("compaction_summary"),
  lastEstimatedTokens: integer("last_estimated_tokens").notNull().default(0),
  ...timestamps(),
}, (t) => [
  uniqueIndex("sessions_user_scope_key").on(t.userId, t.scopeType, t.scopeId),
  check("sessions_valid_scope", sql`(${t.scopeType} = 'main' and ${t.scopeId} = 'default') or (${t.scopeType} = 'side' and length(${t.scopeId}) > 0)`),
]);

export const messages = pgTable("messages", {
  id: uuid().primaryKey().defaultRandom(),
  sessionId: uuid("session_id").notNull().references(() => sessions.id),
  seq: bigserial({ mode: "bigint" }).notNull(),
  role: text({ enum: ["user", "assistant", "tool"] }).notNull(),
  content: text(),
  toolCalls: jsonb("tool_calls").$type<ToolCall[]>(),
  toolCallId: text("tool_call_id"),
  toolName: text("tool_name"),
  status: text({ enum: ["done", "interrupted"] }).notNull(),
  isCompacted: boolean("is_compacted").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("messages_session_seq_key").on(t.sessionId, t.seq),
  index("messages_active_seq_idx").on(t.sessionId, t.seq).where(sql`not ${t.isCompacted}`),
  check("messages_valid_role", sql`${t.role} in ('user', 'assistant', 'tool')`),
  check("messages_valid_status", sql`${t.status} = 'done' or (${t.status} = 'interrupted' and ${t.role} = 'assistant' and ${t.toolCalls} is null)`),
  check("messages_valid_tool_fields", sql`
    (${t.role} = 'assistant' or ${t.toolCalls} is null) and
    ((${t.role} = 'tool' and ${t.toolCallId} is not null and ${t.toolName} is not null) or
     (${t.role} <> 'tool' and ${t.toolCallId} is null and ${t.toolName} is null))`),
]);

export const asyncTasks = pgTable("async_tasks", {
  id: uuid().primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  sourceSessionId: uuid("source_session_id").notNull().references(() => sessions.id),
  followUpId: uuid("follow_up_id"),
  taskType: text("task_type").notNull(),
  title: text().notNull(),
  payload: jsonb().$type<TaskPayload>().notNull(),
  status: text({ enum: taskStatuses }).notNull().default("pending"),
  resultSummary: text("result_summary"),
  errorMessage: text("error_message"),
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
  ...timestamps(),
}, (t) => [
  index("async_tasks_user_idx").on(t.userId),
  index("async_tasks_session_idx").on(t.sourceSessionId, t.status),
  index("async_tasks_pending_idx").on(t.createdAt).where(sql`${t.status} = 'pending'`),
  check("async_tasks_valid_status", sql`${t.status} in ('pending', 'running', 'completed', 'failed', 'cancelled')`),
  check("async_tasks_summary_limit", sql`char_length(${t.resultSummary}) <= 500`),
]);

export const inboxEvents = pgTable("inbox_events", {
  seq: bigserial({ mode: "bigint" }).primaryKey(),
  userId: text("user_id").notNull(),
  taskId: uuid("task_id").notNull().unique().references(() => asyncTasks.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("inbox_events_user_seq_idx").on(t.userId, t.seq)]);

export type Session = typeof sessions.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;

// Only successfully processed user turns are eligible. No second copy of chat content.
export const dreamSources = pgTable("dream_sources", {
  messageId: uuid("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
  partition: text().notNull(), topics: jsonb().$type<string[]>().notNull(),
  audited: boolean().notNull().default(false),
  reviewed: boolean().notNull().default(false),
}, t => [index("dream_pending_idx").on(t.partition, t.reviewed)]);

export const dreamRuns = pgTable("dream_runs", {
  id: uuid().primaryKey().defaultRandom(),
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  partition: text().notNull(), mode: text().notNull(), status: text().notNull(),
  revision: text().notNull(), checkpoint: jsonb(), undo: jsonb().notNull().default([]),
  ...timestamps(),
}, t => [index("dream_runs_idx").on(t.partition, t.createdAt)]);

// Absence is opt-out. Only the Main session can own this preference.
export const carePreferences = pgTable("care_preferences", {
  sessionId: uuid("session_id").primaryKey().references(() => sessions.id, { onDelete: "cascade" }),
  namespace: text().notNull(),
  through: bigint({ mode: "bigint" }).notNull(),
  muted: jsonb().$type<{ topic: string; until: string | null }[]>().notNull().default([]),
});

export type Care = {
  kind: "event" | "emotion";
  expires: string;
  end: string | null;
  moveId?: string;
  moveQuote?: string;
};

// Only eligible chat turns enter discovery. The original text stays in messages.
export const discoveryTurns = pgTable("discovery_turns", {
  messageId: uuid("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
  care: boolean().notNull().default(false),
  careAllowed: boolean("care_allowed"),
  replyId: uuid("reply_id").references(() => messages.id, { onDelete: "set null" }),
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  namespace: text().notNull(),
  queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
}, t => [
  index("discovery_pending").on(t.namespace, t.sessionId, t.queuedAt).where(sql`${t.processedAt} is null`),
  index("discovery_history").on(t.namespace, t.sessionId, t.processedAt),
]);

// A revision identifies a single wake-up. Queues carry only its id and revision.
export const followUps = pgTable("follow_ups", {
  id: uuid().primaryKey().defaultRandom(),
  namespace: text().notNull(),
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  key: text().notNull(),
  source: text({ enum: ["user", "app", "discovered"] }).notNull(),
  objective: text().notNull(),
  evidence: text(),
  matter: jsonb().$type<{ subject: string; aspect: string | null; intentId?: string; priorId?: string; triggerId?: string; care?: Care }>(),
  skill: text(),
  direct: boolean().notNull().default(false),
  quietHours: jsonb("quiet_hours").$type<{ start: string; end: string; timeZone: string }>(),
  intervalSeconds: integer("interval_seconds"),
  state: text({ enum: ["ready", "waiting", "closed", "failed"] }).notNull().default("ready"),
  dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
  nextAt: timestamp("next_at", { withTimezone: true }).notNull(),
  revision: integer().notNull().default(0),
  taskId: uuid("task_id"),
  ...timestamps(),
}, t => [
  uniqueIndex("follow_up_key").on(t.namespace, t.sessionId, t.key),
  index("follow_up_due").on(t.namespace, t.nextAt).where(sql`${t.state} = 'ready'`),
  index("follow_up_worker").on(t.taskId),
  check("valid_follow_up", sql`${t.source} in ('user','app','discovered') and ${t.state} in ('ready','waiting','closed','failed')
    and (${t.intervalSeconds} is null or ${t.intervalSeconds} >= 60)
    and (${t.source} <> 'discovered' or (not ${t.direct} and ${t.skill} is null and ${t.intervalSeconds} is null))`),
]);

// The assistant message is the only copy of a notification's body.
export const proactiveDeliveries = pgTable("proactive_deliveries", {
  messageId: uuid("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
  followUpId: uuid("follow_up_id").notNull().references(() => followUps.id, { onDelete: "cascade" }),
  revision: integer().notNull(),
  taskId: uuid("task_id"),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }).notNull().defaultNow(),
  acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
}, t => [
  uniqueIndex("proactive_delivery_once").on(t.followUpId, t.revision),
  index("proactive_delivery_time").on(t.deliveredAt),
]);

// Keep the transcript intact. These rows only control use by the assistant.
export const memoryMasks = pgTable("memory_masks", {
  messageId: uuid("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
});
export const memoryVisible = sql`not exists (select 1 from memory_masks where message_id = ${messages.id})`;

export type ErasureTarget = { document: string; unit: string; message: string; digest: string; style?: string[];
  previewHash?: string;
  superseded?: string[];
  withheldTitles?: string[];
  // Persist offsets and a fingerprint only. The original chat is never rewritten.
  refresh?: { page: string; model: string; operation: string }[];
  edit?: { start: number; end: number; hash: string; session: string; at: string; unit?: string };
};
export const erasures = pgTable("memory_erasures", {
  id: uuid().primaryKey(),
  bank: text().notNull(),
  session: uuid().notNull(),
  version: text().notNull(),
  through: bigint({ mode: "bigint" }).notNull(),
  state: text({ enum: ["preview", "pending", "partial", "verified", "isolated"] }).notNull(),
  targets: jsonb().$type<ErasureTarget[]>().notNull(),
  pages: jsonb().$type<string[]>().notNull(),
  ...timestamps(),
}, t => [index("erasure_bank").on(t.bank, t.through)]);
