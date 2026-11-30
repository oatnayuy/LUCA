import { sql } from "drizzle-orm";
import { bigserial, boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export const scopeTypes = ["main", "side"] as const;
export const taskStatuses = ["pending", "running", "completed", "failed", "cancelled"] as const;
export type ScopeType = typeof scopeTypes[number];
export type TaskStatus = typeof taskStatuses[number];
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
