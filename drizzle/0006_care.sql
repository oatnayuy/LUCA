CREATE TABLE "care_preferences" (
	"session_id" uuid PRIMARY KEY NOT NULL,
	"namespace" text NOT NULL,
	"through" bigint NOT NULL,
	"muted" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "discovery_turns" ADD COLUMN "care" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "discovery_turns" ADD COLUMN "care_allowed" boolean;--> statement-breakpoint
ALTER TABLE "care_preferences" ADD CONSTRAINT "care_preferences_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;