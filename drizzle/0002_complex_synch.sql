CREATE TYPE "public"."plan_tier" AS ENUM('BASIC', 'VIP', 'CONFERENCE', 'ADDON');--> statement-breakpoint
DROP TABLE "auth_challenges" CASCADE;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "tier" "plan_tier" DEFAULT 'BASIC' NOT NULL;