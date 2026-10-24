CREATE TYPE "public"."desk_payment_method" AS ENUM('CASH', 'TRANSFER', 'POS');--> statement-breakpoint
CREATE TABLE "desk_sales" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purchase_session_id" uuid NOT NULL,
	"sold_by" uuid NOT NULL,
	"payment_method" "desk_payment_method" NOT NULL,
	"amount_received_kobo" bigint NOT NULL,
	"change_given_kobo" bigint DEFAULT 0 NOT NULL,
	"transaction_reference" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_sales_purchase_session_id_unique" UNIQUE("purchase_session_id"),
	CONSTRAINT "desk_sales_reference_required" CHECK ("desk_sales"."payment_method" = 'CASH' or "desk_sales"."transaction_reference" is not null),
	CONSTRAINT "desk_sales_amounts_valid" CHECK ("desk_sales"."amount_received_kobo" > 0 and "desk_sales"."change_given_kobo" >= 0)
);
--> statement-breakpoint
ALTER TABLE "desk_sales" ADD CONSTRAINT "desk_sales_purchase_session_id_purchase_sessions_id_fk" FOREIGN KEY ("purchase_session_id") REFERENCES "public"."purchase_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_sales" ADD CONSTRAINT "desk_sales_sold_by_users_id_fk" FOREIGN KEY ("sold_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "desk_sales_reference_uq" ON "desk_sales" USING btree ("payment_method","transaction_reference");--> statement-breakpoint
CREATE INDEX "desk_sales_sold_by_idx" ON "desk_sales" USING btree ("sold_by","created_at");