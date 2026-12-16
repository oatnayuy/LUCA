CREATE TABLE "dream_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"partition" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"revision" text NOT NULL,
	"checkpoint" jsonb,
	"undo" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dream_sources" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"partition" text NOT NULL,
	"topics" jsonb NOT NULL,
	"reviewed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dream_runs" ADD CONSTRAINT "dream_runs_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dream_sources" ADD CONSTRAINT "dream_sources_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dream_runs_idx" ON "dream_runs" USING btree ("partition","created_at");--> statement-breakpoint
CREATE INDEX "dream_pending_idx" ON "dream_sources" USING btree ("partition","reviewed");