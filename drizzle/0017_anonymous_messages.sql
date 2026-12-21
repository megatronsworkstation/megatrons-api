CREATE TABLE IF NOT EXISTS "anonymous_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"thread_id" uuid NOT NULL,
	"parent_id" uuid,
	"part_number" integer DEFAULT 1 NOT NULL,
	"message" text NOT NULL,
	"chain_token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "anonymous_messages_thread_idx" ON "anonymous_messages" USING btree ("thread_id","part_number");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "anonymous_messages_created_idx" ON "anonymous_messages" USING btree ("created_at");
