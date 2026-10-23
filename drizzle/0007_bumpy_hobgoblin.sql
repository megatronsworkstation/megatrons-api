CREATE TABLE "app_settings" (
	"id" text PRIMARY KEY DEFAULT 'current' NOT NULL,
	"schedule" jsonb,
	"payment_destinations" jsonb,
	"day_counting_mode" text,
	"late_hourly_policy" text,
	"support" jsonb,
	"payment_reference_prefix" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
