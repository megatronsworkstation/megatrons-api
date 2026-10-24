ALTER TABLE "purchase_receipts" ADD COLUMN "review_outcome" text;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD COLUMN "review_reason" text;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD COLUMN "reviewed_by" uuid;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_review_outcome" CHECK ("purchase_receipts"."review_outcome" is null or "purchase_receipts"."review_outcome" in ('VERIFIED', 'REJECTED'));--> statement-breakpoint
-- Backfill: reviews so far lived only on the purchase. Copy each reviewed order's outcome onto
-- the receipt version staff looked at (the latest one when that was not recorded).
UPDATE "purchase_receipts" AS r
SET "review_outcome" = p."status"::text,
	"review_reason" = p."review_reason",
	"reviewed_by" = p."reviewed_by",
	"reviewed_at" = p."reviewed_at"
FROM "purchase_sessions" AS p
WHERE p."status" IN ('VERIFIED', 'REJECTED')
	AND r."id" = coalesce(p."reviewed_receipt_id", p."latest_receipt_id")
	AND r."review_outcome" IS NULL;
