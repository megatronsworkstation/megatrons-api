CREATE TABLE "plan_types" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" "plan_tier" NOT NULL,
	"perks" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "plan_types_name_uq" ON "plan_types" USING btree ("name");