CREATE TABLE "follow_ups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"namespace" text NOT NULL,
	"session_id" uuid NOT NULL,
	"key" text NOT NULL,
	"source" text NOT NULL,
	"objective" text NOT NULL,
	"evidence" text,
	"skill" text,
	"direct" boolean DEFAULT false NOT NULL,
	"quiet_hours" jsonb,
	"interval_seconds" integer,
	"state" text DEFAULT 'ready' NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"next_at" timestamp with time zone NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"task_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "valid_follow_up" CHECK ("follow_ups"."source" in ('user','app','discovered') and "follow_ups"."state" in ('ready','waiting','closed','failed')
    and ("follow_ups"."interval_seconds" is null or "follow_ups"."interval_seconds" >= 60)
    and ("follow_ups"."source" <> 'discovered' or (not "follow_ups"."direct" and "follow_ups"."skill" is null and "follow_ups"."interval_seconds" is null)))
);
--> statement-breakpoint
CREATE TABLE "proactive_deliveries" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"follow_up_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"task_id" uuid,
	"delivered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "async_tasks" ADD COLUMN "follow_up_id" uuid;--> statement-breakpoint
ALTER TABLE "follow_ups" ADD CONSTRAINT "follow_ups_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proactive_deliveries" ADD CONSTRAINT "proactive_deliveries_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proactive_deliveries" ADD CONSTRAINT "proactive_deliveries_follow_up_id_follow_ups_id_fk" FOREIGN KEY ("follow_up_id") REFERENCES "public"."follow_ups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "follow_up_key" ON "follow_ups" USING btree ("namespace","session_id","key");--> statement-breakpoint
CREATE INDEX "follow_up_due" ON "follow_ups" USING btree ("namespace","next_at") WHERE "follow_ups"."state" = 'ready';--> statement-breakpoint
CREATE INDEX "follow_up_worker" ON "follow_ups" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "proactive_delivery_once" ON "proactive_deliveries" USING btree ("follow_up_id","revision");--> statement-breakpoint
CREATE INDEX "proactive_delivery_time" ON "proactive_deliveries" USING btree ("delivered_at");