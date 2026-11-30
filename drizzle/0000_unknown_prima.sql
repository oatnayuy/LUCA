CREATE TABLE "async_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"source_session_id" uuid NOT NULL,
	"task_type" text NOT NULL,
	"title" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result_summary" text,
	"error_message" text,
	"notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "async_tasks_valid_status" CHECK ("async_tasks"."status" in ('pending', 'running', 'completed', 'failed', 'cancelled')),
	CONSTRAINT "async_tasks_summary_limit" CHECK (char_length("async_tasks"."result_summary") <= 500)
);
--> statement-breakpoint
CREATE TABLE "inbox_events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_events_task_id_unique" UNIQUE("task_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"seq" bigserial NOT NULL,
	"role" text NOT NULL,
	"content" text,
	"tool_calls" jsonb,
	"tool_call_id" text,
	"tool_name" text,
	"status" text NOT NULL,
	"is_compacted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_valid_role" CHECK ("messages"."role" in ('user', 'assistant', 'tool')),
	CONSTRAINT "messages_valid_status" CHECK ("messages"."status" = 'done' or ("messages"."status" = 'interrupted' and "messages"."role" = 'assistant' and "messages"."tool_calls" is null)),
	CONSTRAINT "messages_valid_tool_fields" CHECK (
    ("messages"."role" = 'assistant' or "messages"."tool_calls" is null) and
    (("messages"."role" = 'tool' and "messages"."tool_call_id" is not null and "messages"."tool_name" is not null) or
     ("messages"."role" <> 'tool' and "messages"."tool_call_id" is null and "messages"."tool_name" is null)))
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"scope_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"frozen_memory_snapshot" text,
	"compaction_summary" text,
	"last_estimated_tokens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_valid_scope" CHECK (("sessions"."scope_type" = 'main' and "sessions"."scope_id" = 'default') or ("sessions"."scope_type" = 'side' and length("sessions"."scope_id") > 0))
);
--> statement-breakpoint
ALTER TABLE "async_tasks" ADD CONSTRAINT "async_tasks_source_session_id_sessions_id_fk" FOREIGN KEY ("source_session_id") REFERENCES "public"."sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_events" ADD CONSTRAINT "inbox_events_task_id_async_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."async_tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "async_tasks_user_idx" ON "async_tasks" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "async_tasks_session_idx" ON "async_tasks" USING btree ("source_session_id","status");--> statement-breakpoint
CREATE INDEX "async_tasks_pending_idx" ON "async_tasks" USING btree ("created_at") WHERE "async_tasks"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "inbox_events_user_seq_idx" ON "inbox_events" USING btree ("user_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_session_seq_key" ON "messages" USING btree ("session_id","seq");--> statement-breakpoint
CREATE INDEX "messages_active_seq_idx" ON "messages" USING btree ("session_id","seq") WHERE not "messages"."is_compacted";--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_user_scope_key" ON "sessions" USING btree ("user_id","scope_type","scope_id");