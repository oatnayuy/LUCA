CREATE TABLE "memory_erasures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bank" text NOT NULL,
	"session" uuid NOT NULL,
	"version" text NOT NULL,
	"through" bigint NOT NULL,
	"state" text NOT NULL,
	"targets" jsonb NOT NULL,
	"pages" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_masks" (
	"message_id" uuid PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE "memory_masks" ADD CONSTRAINT "memory_masks_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "erasure_bank" ON "memory_erasures" USING btree ("bank","through");