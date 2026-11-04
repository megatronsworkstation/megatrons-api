ALTER TABLE "purchase_sessions" ADD COLUMN IF NOT EXISTS "receipt_no" serial NOT NULL;--> statement-breakpoint
UPDATE "purchase_sessions" AS p SET "receipt_no" = o.n
FROM (SELECT "id", row_number() OVER (ORDER BY "created_at", "id") AS n FROM "purchase_sessions") AS o
WHERE o."id" = p."id";--> statement-breakpoint
SELECT setval(
  pg_get_serial_sequence('purchase_sessions', 'receipt_no'),
  GREATEST((SELECT max("receipt_no") FROM "purchase_sessions"), 1),
  (SELECT count(*) > 0 FROM "purchase_sessions")
);--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'purchase_sessions_receipt_no_unique'
  ) THEN
    ALTER TABLE "purchase_sessions" ADD CONSTRAINT "purchase_sessions_receipt_no_unique" UNIQUE("receipt_no");
  END IF;
END $$;
