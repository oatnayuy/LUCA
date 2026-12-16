CREATE TABLE "discovery_turns" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"reply_id" uuid,
	"session_id" uuid NOT NULL,
	"namespace" text NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "discovery_turns" ADD CONSTRAINT "discovery_turns_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_turns" ADD CONSTRAINT "discovery_turns_reply_id_messages_id_fk" FOREIGN KEY ("reply_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_turns" ADD CONSTRAINT "discovery_turns_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "discovery_pending" ON "discovery_turns" USING btree ("namespace","session_id","queued_at") WHERE "discovery_turns"."processed_at" is null;--> statement-breakpoint
CREATE INDEX "discovery_history" ON "discovery_turns" USING btree ("namespace","session_id","processed_at");