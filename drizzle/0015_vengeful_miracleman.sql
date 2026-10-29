CREATE TABLE IF NOT EXISTS "nomba_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_type" text,
	"transaction_id" text,
	"status" text,
	"amount" integer,
	"received_signature" text,
	"signature_valid" boolean,
	"processed" boolean DEFAULT false NOT NULL,
	"raw" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nomba_incoming_payments" (
	"transaction_id" text PRIMARY KEY NOT NULL,
	"event_type" text,
	"transaction_type" text,
	"amount" integer,
	"sender_name" text,
	"sender_account_number" text,
	"sender_bank_name" text,
	"sender_bank_code" text,
	"order_reference" text,
	"narration" text,
	"paid_at" timestamp with time zone,
	"reconciled_at" timestamp with time zone,
	"reconciled_payment_reference" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "plan_types" ADD COLUMN IF NOT EXISTS "icon" text DEFAULT 'clock' NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nomba_events_transaction_id_idx" ON "nomba_events" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nomba_events_received_at_idx" ON "nomba_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nomba_incoming_sender_account_idx" ON "nomba_incoming_payments" USING btree ("sender_account_number");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nomba_incoming_paid_at_idx" ON "nomba_incoming_payments" USING btree ("paid_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nomba_incoming_order_ref_idx" ON "nomba_incoming_payments" USING btree ("order_reference");
