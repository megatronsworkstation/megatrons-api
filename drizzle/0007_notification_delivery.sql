ALTER TYPE "public"."notification_status" ADD VALUE 'SKIPPED';
--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD COLUMN "lease_token" uuid;
--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD COLUMN "first_attempt_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD COLUMN "provider_message_id" text;
--> statement-breakpoint
UPDATE "notification_jobs" SET "first_attempt_at" = "created_at" WHERE "attempt_count" > 0;
--> statement-breakpoint
CREATE TABLE "receipt_object_reservations" (
  "id" uuid PRIMARY KEY NOT NULL,
  "storage_key" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_object_reservations_key_uq" ON "receipt_object_reservations" USING btree ("storage_key");
--> statement-breakpoint
CREATE INDEX "receipt_object_reservations_expiry_idx" ON "receipt_object_reservations" USING btree ("expires_at");
