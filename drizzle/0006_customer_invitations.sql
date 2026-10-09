CREATE TABLE "customer_invitations" (
  "id" uuid PRIMARY KEY NOT NULL,
  "user_id" uuid NOT NULL,
  "email_normalized" text NOT NULL,
  "token_hash" text NOT NULL,
  "encrypted_token" text NOT NULL,
  "created_by" uuid NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "claimed_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customer_invitations" ADD CONSTRAINT "customer_invitations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "customer_invitations" ADD CONSTRAINT "customer_invitations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_invitations_token_hash_uq" ON "customer_invitations" USING btree ("token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_invitations_pending_user_uq" ON "customer_invitations" USING btree ("user_id") WHERE "claimed_at" is null and "revoked_at" is null;
--> statement-breakpoint
CREATE INDEX "customer_invitations_expiry_idx" ON "customer_invitations" USING btree ("expires_at");
--> statement-breakpoint
ALTER TABLE "oauth_states" ADD COLUMN "invitation_id" uuid;
--> statement-breakpoint
ALTER TABLE "oauth_states" ADD CONSTRAINT "oauth_states_invitation_id_customer_invitations_id_fk" FOREIGN KEY ("invitation_id") REFERENCES "public"."customer_invitations"("id") ON DELETE no action ON UPDATE no action;
