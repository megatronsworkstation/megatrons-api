import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, tsz, updatedAt } from './_shared.js';
import { authProvider, challengePurpose, oauthIntent, userStatus, userType } from './enums.js';

/** §5.1 */
export const users = pgTable(
  'users',
  {
    id: id(),
    name: text('name'),
    email: text('email').notNull(),
    emailNormalized: text('email_normalized').notNull(),
    emailVerifiedAt: tsz('email_verified_at'),
    phone: text('phone'),
    type: userType('type').notNull().default('USER'),
    status: userStatus('status').notNull().default('ACTIVE'),
    suspendedAt: tsz('suspended_at'),
    suspensionReason: text('suspension_reason'),
    deactivatedAt: tsz('deactivated_at'),
    deactivationReason: text('deactivation_reason'),
    /** Latest first receipt submission (§9.1). Abandoned purchase starts do not update this. */
    lastPurchaseAt: tsz('last_purchase_at'),
    lastVerifiedPurchaseAt: tsz('last_verified_purchase_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('users_email_normalized_uq').on(t.emailNormalized),
    index('users_created_at_idx').on(t.createdAt, t.id),
    index('users_last_purchase_at_idx').on(t.lastPurchaseAt),
  ],
);

/** §5.2 — provider identities, kept separate from the profile. */
export const authAccounts = pgTable(
  'auth_accounts',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    provider: authProvider('provider').notNull(),
    providerAccountId: text('provider_account_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('auth_accounts_provider_uq').on(t.provider, t.providerAccountId),
    index('auth_accounts_user_idx').on(t.userId),
  ],
);

/** §5.3 — device/browser logins. Only a keyed hash of the cookie token is stored. */
export const authSessions = pgTable(
  'auth_sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    tokenHash: text('token_hash').notNull(),
    userAgent: text('user_agent'),
    ip: text('ip'),
    createdAt: createdAt(),
    lastSeenAt: tsz('last_seen_at').notNull().defaultNow(),
    expiresAt: tsz('expires_at').notNull(),
    revokedAt: tsz('revoked_at'),
  },
  (t) => [
    uniqueIndex('auth_sessions_token_hash_uq').on(t.tokenHash),
    index('auth_sessions_user_idx').on(t.userId),
  ],
);

/** §5.4 — one challenge carries both the OTP and the magic-link token. */
export const authChallenges = pgTable(
  'auth_challenges',
  {
    id: id(),
    userId: uuid('user_id').references(() => users.id),
    email: text('email').notNull(),
    emailNormalized: text('email_normalized').notNull(),
    purpose: challengePurpose('purpose').notNull(),
    otpHash: text('otp_hash').notNull(),
    magicLinkTokenHash: text('magic_link_token_hash').notNull(),
    returnPath: text('return_path'),
    expiresAt: tsz('expires_at').notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    consumedAt: tsz('consumed_at'),
    revokedAt: tsz('revoked_at'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('auth_challenges_magic_link_uq').on(t.magicLinkTokenHash),
    index('auth_challenges_email_idx')
      .on(t.emailNormalized, t.purpose, t.createdAt)
      .where(sql`${t.consumedAt} is null and ${t.revokedAt} is null`),
  ],
);

/** §6.2 — short-lived OAuth state (serverless: no in-memory store). */
export const oauthStates = pgTable(
  'oauth_states',
  {
    id: id(),
    stateHash: text('state_hash').notNull(),
    provider: authProvider('provider').notNull(),
    intent: oauthIntent('intent').notNull(),
    /** Set for LINK intent: the authenticated user who started the link. */
    userId: uuid('user_id').references(() => users.id),
    codeVerifier: text('code_verifier'),
    nonce: text('nonce'),
    returnPath: text('return_path').notNull().default('/'),
    expiresAt: tsz('expires_at').notNull(),
    consumedAt: tsz('consumed_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('oauth_states_state_hash_uq').on(t.stateHash)],
);

/** Cached result of the pre-signup deliverability check (Plunk /v1/verify). */
export const emailVerifications = pgTable('email_verifications', {
  emailNormalized: text('email_normalized').primaryKey(),
  allowed: boolean('allowed').notNull(),
  /** Raw provider response, for support debugging. */
  result: jsonb('result').notNull(),
  checkedAt: tsz('checked_at').notNull().defaultNow(),
});
