-- Same changes as the passing-tests branch's 0006_complete-main-workflows, renumbered to run
-- after main's 0006/0007. Guarded so it is a no-op on a database that already applied that file.
CREATE TABLE IF NOT EXISTS "pending_email_changes" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"email_normalized" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_email_changes_email_normalized_unique" UNIQUE("email_normalized"),
	CONSTRAINT "pending_email_changes_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "receipt_objects" (
	"storage_key" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD COLUMN IF NOT EXISTS "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD COLUMN IF NOT EXISTS "first_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD COLUMN IF NOT EXISTS "provider_message_id" text;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "pending_email_changes" ADD CONSTRAINT "pending_email_changes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
