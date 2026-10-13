ALTER TABLE IF EXISTS "perks" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE IF EXISTS "plan_perks" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE IF EXISTS "vouchers" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE IF EXISTS "perks" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "plan_perks" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "vouchers" CASCADE;--> statement-breakpoint
ALTER TABLE IF EXISTS "usage_sessions" DROP CONSTRAINT IF EXISTS "usage_sessions_voucher_id_vouchers_id_fk";
--> statement-breakpoint
DROP INDEX IF EXISTS "purchase_receipts_version_uq";--> statement-breakpoint
DROP INDEX IF EXISTS "purchase_sessions_payment_reference_uq";--> statement-breakpoint
DROP INDEX IF EXISTS "purchase_sessions_verified_payment_uq";--> statement-breakpoint
DROP INDEX IF EXISTS "usage_sessions_voucher_uq";--> statement-breakpoint
ALTER TABLE "purchase_receipts" ALTER COLUMN "purchase_session_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_receipts_version_idx" ON "purchase_receipts" USING btree ("purchase_session_id","version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_sessions_payment_reference_idx" ON "purchase_sessions" USING btree ("payment_reference");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_sessions_verified_payment_idx" ON "purchase_sessions" USING btree ("verified_payment_destination_id","verified_payment_reference");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "usage_sessions_purchase_uq" ON "usage_sessions" USING btree ("purchase_session_id");--> statement-breakpoint
ALTER TABLE IF EXISTS "usage_sessions" DROP COLUMN IF EXISTS "voucher_id";