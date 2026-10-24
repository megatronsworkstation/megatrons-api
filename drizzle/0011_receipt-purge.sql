ALTER TABLE "purchase_receipts" ALTER COLUMN "storage_key" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD COLUMN "purged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_file_or_purged" CHECK (("purchase_receipts"."storage_key" is null) = ("purchase_receipts"."purged_at" is not null));