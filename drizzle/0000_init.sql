CREATE TYPE "public"."auth_provider" AS ENUM('GOOGLE', 'APPLE', 'EMAIL');--> statement-breakpoint
CREATE TYPE "public"."challenge_purpose" AS ENUM('EMAIL_LOGIN', 'EMAIL_CHANGE');--> statement-breakpoint
CREATE TYPE "public"."day_counting_mode" AS ENUM('CONSECUTIVE_DAYS', 'ATTENDANCE_DAYS');--> statement-breakpoint
CREATE TYPE "public"."duration_unit" AS ENUM('HOURS', 'DAYS');--> statement-breakpoint
CREATE TYPE "public"."notification_status" AS ENUM('PENDING', 'SENT', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."notification_type" AS ENUM('LOGIN_CHALLENGE', 'EMAIL_CHANGE_CHALLENGE', 'EMAIL_CHANGED_NOTICE', 'ACCOUNT_INVITATION', 'VOUCHER_ISSUED', 'VOUCHER_RESENT', 'PURCHASE_REJECTED', 'VOUCHER_REVOKED', 'SESSION_ACTIVATED');--> statement-breakpoint
CREATE TYPE "public"."oauth_intent" AS ENUM('LOGIN', 'LINK');--> statement-breakpoint
CREATE TYPE "public"."perk_status" AS ENUM('ACTIVE', 'ARCHIVED');--> statement-breakpoint
CREATE TYPE "public"."plan_status" AS ENUM('ACTIVE', 'ARCHIVED');--> statement-breakpoint
CREATE TYPE "public"."purchase_status" AS ENUM('AWAITING_RECEIPT', 'PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."request_key_status" AS ENUM('IN_PROGRESS', 'COMPLETED');--> statement-breakpoint
CREATE TYPE "public"."usage_session_status" AS ENUM('ACTIVE', 'EXPIRED', 'TERMINATED');--> statement-breakpoint
CREATE TYPE "public"."user_status" AS ENUM('ACTIVE', 'SUSPENDED', 'DEACTIVATED');--> statement-breakpoint
CREATE TYPE "public"."user_type" AS ENUM('USER', 'ADMIN');--> statement-breakpoint
CREATE TYPE "public"."voucher_status" AS ENUM('UNUSED', 'REDEEMED', 'REVOKED');--> statement-breakpoint
CREATE TABLE "auth_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" "auth_provider" NOT NULL,
	"provider_account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_challenges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"email" text NOT NULL,
	"email_normalized" text NOT NULL,
	"purpose" "challenge_purpose" NOT NULL,
	"otp_hash" text NOT NULL,
	"magic_link_token_hash" text NOT NULL,
	"return_path" text,
	"expires_at" timestamp with time zone NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"user_agent" text,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "email_verifications" (
	"email_normalized" text PRIMARY KEY NOT NULL,
	"allowed" boolean NOT NULL,
	"result" jsonb NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_states" (
	"id" uuid PRIMARY KEY NOT NULL,
	"state_hash" text NOT NULL,
	"provider" "auth_provider" NOT NULL,
	"intent" "oauth_intent" NOT NULL,
	"user_id" uuid,
	"code_verifier" text,
	"nonce" text,
	"return_path" text DEFAULT '/' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text,
	"email" text NOT NULL,
	"email_normalized" text NOT NULL,
	"email_verified_at" timestamp with time zone,
	"phone" text,
	"type" "user_type" DEFAULT 'USER' NOT NULL,
	"status" "user_status" DEFAULT 'ACTIVE' NOT NULL,
	"suspended_at" timestamp with time zone,
	"suspension_reason" text,
	"deactivated_at" timestamp with time zone,
	"deactivation_reason" text,
	"last_purchase_at" timestamp with time zone,
	"last_verified_purchase_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "perks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"normalized_label" text NOT NULL,
	"status" "perk_status" DEFAULT 'ACTIVE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plan_perks" (
	"plan_id" uuid NOT NULL,
	"perk_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "plan_perks_plan_id_perk_id_pk" PRIMARY KEY("plan_id","perk_id")
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"normalized_title" text NOT NULL,
	"icon" text NOT NULL,
	"color" text NOT NULL,
	"price_kobo" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"duration_value" integer NOT NULL,
	"duration_unit" "duration_unit" NOT NULL,
	"day_counting_mode" "day_counting_mode",
	"status" "plan_status" DEFAULT 'ACTIVE' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plans_price_positive" CHECK ("plans"."price_kobo" > 0),
	CONSTRAINT "plans_duration_positive" CHECK ("plans"."duration_value" > 0),
	CONSTRAINT "plans_currency_ngn" CHECK ("plans"."currency" = 'NGN'),
	CONSTRAINT "plans_day_mode_required" CHECK (("plans"."duration_unit" = 'HOURS' and "plans"."day_counting_mode" is null)
       or ("plans"."duration_unit" = 'DAYS' and ("plans"."duration_value" = 1 or "plans"."day_counting_mode" is not null)))
);
--> statement-breakpoint
CREATE TABLE "purchase_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purchase_session_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"storage_key" text NOT NULL,
	"original_filename" text,
	"detected_content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"checksum" text NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchase_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"plan_snapshot" jsonb NOT NULL,
	"payment_instruction_snapshot" jsonb NOT NULL,
	"payment_reference" text NOT NULL,
	"expected_amount_kobo" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"status" "purchase_status" DEFAULT 'AWAITING_RECEIPT' NOT NULL,
	"latest_receipt_id" uuid,
	"submitted_at" timestamp with time zone,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"reviewed_receipt_id" uuid,
	"review_reason" text,
	"verified_payment_reference" text,
	"verified_payment_destination_id" text,
	"verified_amount_kobo" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_sessions_amount_positive" CHECK ("purchase_sessions"."expected_amount_kobo" > 0)
);
--> statement-breakpoint
CREATE TABLE "receipt_uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"purchase_session_id" uuid NOT NULL,
	"tmp_storage_key" text NOT NULL,
	"original_filename" text,
	"declared_content_type" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vouchers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purchase_session_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"encrypted_code" text NOT NULL,
	"code_hint" text NOT NULL,
	"status" "voucher_status" DEFAULT 'UNUSED' NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redeemed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"revocation_reason" text
);
--> statement-breakpoint
CREATE TABLE "check_ins" (
	"id" uuid PRIMARY KEY NOT NULL,
	"usage_session_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"checked_in_at" timestamp with time zone NOT NULL,
	"checked_in_by" uuid NOT NULL,
	"access_ends_at" timestamp with time zone NOT NULL,
	"closing_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"voucher_id" uuid NOT NULL,
	"purchase_session_id" uuid NOT NULL,
	"plan_snapshot" jsonb NOT NULL,
	"status" "usage_session_status" DEFAULT 'ACTIVE' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"start_business_date" date NOT NULL,
	"expires_at" timestamp with time zone,
	"days_used" integer,
	"shortened_from_minutes" integer,
	"terminated_at" timestamp with time zone,
	"terminated_by" uuid,
	"termination_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_sessions_days_used_nonneg" CHECK ("usage_sessions"."days_used" is null or "usage_sessions"."days_used" >= 0)
);
--> statement-breakpoint
CREATE TABLE "admin_actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"admin_id" uuid NOT NULL,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"reason" text,
	"changes" jsonb,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_key" text NOT NULL,
	"type" "notification_type" NOT NULL,
	"user_id" uuid,
	"to_email" text NOT NULL,
	"record_id" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "notification_status" DEFAULT 'PENDING' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"last_error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"bucket" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rate_limits_bucket_window_start_pk" PRIMARY KEY("bucket","window_start")
);
--> statement-breakpoint
CREATE TABLE "request_keys" (
	"actor_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status" "request_key_status" DEFAULT 'IN_PROGRESS' NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"result_reference" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "request_keys_actor_id_operation_key_pk" PRIMARY KEY("actor_id","operation","key")
);
--> statement-breakpoint
ALTER TABLE "auth_accounts" ADD CONSTRAINT "auth_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_challenges" ADD CONSTRAINT "auth_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_states" ADD CONSTRAINT "oauth_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_perks" ADD CONSTRAINT "plan_perks_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_perks" ADD CONSTRAINT "plan_perks_perk_id_perks_id_fk" FOREIGN KEY ("perk_id") REFERENCES "public"."perks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_purchase_session_id_purchase_sessions_id_fk" FOREIGN KEY ("purchase_session_id") REFERENCES "public"."purchase_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_sessions" ADD CONSTRAINT "purchase_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_sessions" ADD CONSTRAINT "purchase_sessions_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_sessions" ADD CONSTRAINT "purchase_sessions_latest_receipt_id_purchase_receipts_id_fk" FOREIGN KEY ("latest_receipt_id") REFERENCES "public"."purchase_receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_sessions" ADD CONSTRAINT "purchase_sessions_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_sessions" ADD CONSTRAINT "purchase_sessions_reviewed_receipt_id_purchase_receipts_id_fk" FOREIGN KEY ("reviewed_receipt_id") REFERENCES "public"."purchase_receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_uploads" ADD CONSTRAINT "receipt_uploads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_uploads" ADD CONSTRAINT "receipt_uploads_purchase_session_id_purchase_sessions_id_fk" FOREIGN KEY ("purchase_session_id") REFERENCES "public"."purchase_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_purchase_session_id_purchase_sessions_id_fk" FOREIGN KEY ("purchase_session_id") REFERENCES "public"."purchase_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_ins" ADD CONSTRAINT "check_ins_usage_session_id_usage_sessions_id_fk" FOREIGN KEY ("usage_session_id") REFERENCES "public"."usage_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_ins" ADD CONSTRAINT "check_ins_checked_in_by_users_id_fk" FOREIGN KEY ("checked_in_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_sessions" ADD CONSTRAINT "usage_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_sessions" ADD CONSTRAINT "usage_sessions_voucher_id_vouchers_id_fk" FOREIGN KEY ("voucher_id") REFERENCES "public"."vouchers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_sessions" ADD CONSTRAINT "usage_sessions_purchase_session_id_purchase_sessions_id_fk" FOREIGN KEY ("purchase_session_id") REFERENCES "public"."purchase_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_sessions" ADD CONSTRAINT "usage_sessions_terminated_by_users_id_fk" FOREIGN KEY ("terminated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_actions" ADD CONSTRAINT "admin_actions_admin_id_users_id_fk" FOREIGN KEY ("admin_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_jobs" ADD CONSTRAINT "notification_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_keys" ADD CONSTRAINT "request_keys_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "auth_accounts_provider_uq" ON "auth_accounts" USING btree ("provider","provider_account_id");--> statement-breakpoint
CREATE INDEX "auth_accounts_user_idx" ON "auth_accounts" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_challenges_magic_link_uq" ON "auth_challenges" USING btree ("magic_link_token_hash");--> statement-breakpoint
CREATE INDEX "auth_challenges_email_idx" ON "auth_challenges" USING btree ("email_normalized","purpose","created_at") WHERE "auth_challenges"."consumed_at" is null and "auth_challenges"."revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "auth_sessions_token_hash_uq" ON "auth_sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "auth_sessions_user_idx" ON "auth_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_states_state_hash_uq" ON "oauth_states" USING btree ("state_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_normalized_uq" ON "users" USING btree ("email_normalized");--> statement-breakpoint
CREATE INDEX "users_created_at_idx" ON "users" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "users_last_purchase_at_idx" ON "users" USING btree ("last_purchase_at");--> statement-breakpoint
CREATE UNIQUE INDEX "perks_key_uq" ON "perks" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "perks_normalized_label_uq" ON "perks" USING btree ("normalized_label");--> statement-breakpoint
CREATE INDEX "plan_perks_perk_idx" ON "plan_perks" USING btree ("perk_id");--> statement-breakpoint
CREATE UNIQUE INDEX "plans_active_title_uq" ON "plans" USING btree ("normalized_title") WHERE "plans"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "plans_status_idx" ON "plans" USING btree ("status","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_receipts_version_uq" ON "purchase_receipts" USING btree ("purchase_session_id","version");--> statement-breakpoint
CREATE INDEX "purchase_receipts_checksum_idx" ON "purchase_receipts" USING btree ("checksum");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_sessions_payment_reference_uq" ON "purchase_sessions" USING btree ("payment_reference");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_sessions_verified_payment_uq" ON "purchase_sessions" USING btree ("verified_payment_destination_id","verified_payment_reference") WHERE "purchase_sessions"."verified_payment_reference" is not null;--> statement-breakpoint
CREATE INDEX "purchase_sessions_user_idx" ON "purchase_sessions" USING btree ("user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "purchase_sessions_status_idx" ON "purchase_sessions" USING btree ("status","submitted_at","id");--> statement-breakpoint
CREATE INDEX "receipt_uploads_expiry_idx" ON "receipt_uploads" USING btree ("expires_at") WHERE "receipt_uploads"."consumed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "vouchers_purchase_uq" ON "vouchers" USING btree ("purchase_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "vouchers_code_hash_uq" ON "vouchers" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "vouchers_user_idx" ON "vouchers" USING btree ("user_id","issued_at","id");--> statement-breakpoint
CREATE INDEX "vouchers_status_idx" ON "vouchers" USING btree ("status","issued_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "check_ins_session_date_uq" ON "check_ins" USING btree ("usage_session_id","business_date");--> statement-breakpoint
CREATE INDEX "check_ins_business_date_idx" ON "check_ins" USING btree ("business_date","checked_in_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "usage_sessions_voucher_uq" ON "usage_sessions" USING btree ("voucher_id");--> statement-breakpoint
CREATE UNIQUE INDEX "usage_sessions_one_active_per_user_uq" ON "usage_sessions" USING btree ("user_id") WHERE "usage_sessions"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "usage_sessions_status_idx" ON "usage_sessions" USING btree ("status","started_at","id");--> statement-breakpoint
CREATE INDEX "usage_sessions_user_idx" ON "usage_sessions" USING btree ("user_id","started_at","id");--> statement-breakpoint
CREATE INDEX "admin_actions_target_idx" ON "admin_actions" USING btree ("target_type","target_id","created_at");--> statement-breakpoint
CREATE INDEX "admin_actions_admin_idx" ON "admin_actions" USING btree ("admin_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_jobs_event_key_uq" ON "notification_jobs" USING btree ("event_key");--> statement-breakpoint
CREATE INDEX "notification_jobs_due_idx" ON "notification_jobs" USING btree ("next_attempt_at") WHERE "notification_jobs"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "request_keys_expires_idx" ON "request_keys" USING btree ("expires_at");