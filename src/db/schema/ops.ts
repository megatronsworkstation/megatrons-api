import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, tsz, updatedAt } from './_shared.js';
import { notificationStatus, notificationType, requestKeyStatus } from './enums.js';
import { users } from './users.js';

/** §5.12 — never store passwords, tokens, OTPs, full voucher codes, or file contents here. */
export const adminActions = pgTable(
  'admin_actions',
  {
    id: id(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => users.id),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    reason: text('reason'),
    changes: jsonb('changes').$type<Record<string, unknown>>(),
    requestId: text('request_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('admin_actions_target_idx').on(t.targetType, t.targetId, t.createdAt),
    index('admin_actions_admin_idx').on(t.adminId, t.createdAt),
  ],
);

/** §5.13 — outbox for emails. Written in the same transaction as the business event. */
export const notificationJobs = pgTable(
  'notification_jobs',
  {
    id: id(),
    /** Unique business-event key; also sent to Plunk as the Idempotency-Key. */
    eventKey: text('event_key').notNull(),
    type: notificationType('type').notNull(),
    userId: uuid('user_id').references(() => users.id),
    /** Recipient address captured at enqueue time. */
    toEmail: text('to_email').notNull(),
    recordId: text('record_id'),
    /** Template data. Must not contain secrets except where the email itself needs them. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    status: notificationStatus('status').notNull().default('PENDING'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: tsz('next_attempt_at').notNull().defaultNow(),
    lockedUntil: tsz('locked_until'),
    leaseToken: uuid('lease_token'),
    firstAttemptAt: tsz('first_attempt_at'),
    providerMessageId: text('provider_message_id'),
    lastError: text('last_error'),
    sentAt: tsz('sent_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('notification_jobs_event_key_uq').on(t.eventKey),
    index('notification_jobs_due_idx')
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'PENDING'`),
  ],
);

/** §5.13, §7 — idempotency keys for write operations. */
export const requestKeys = pgTable(
  'request_keys',
  {
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    operation: text('operation').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: requestKeyStatus('status').notNull().default('IN_PROGRESS'),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    resultReference: text('result_reference'),
    createdAt: createdAt(),
    expiresAt: tsz('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.actorId, t.operation, t.key] }),
    index('request_keys_expires_idx').on(t.expiresAt),
  ],
);

/** Fixed-window counters (serverless: no shared memory between instances). */
export const rateLimits = pgTable(
  'rate_limits',
  {
    bucket: text('bucket').notNull(),
    windowStart: tsz('window_start').notNull(),
    count: integer('count').notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.bucket, t.windowStart] })],
);

/**
 * Event log behind the admin SSE stream. Rows are written in the same transaction
 * as the action they describe; the stream polls by id, so any instance can serve
 * any subscriber and reconnects resume from Last-Event-ID. Pruned by the cron task.
 */
export const adminEvents = pgTable(
  'admin_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /**
     * Writing transaction's id. Serial ids are not committed in order, so the stream
     * only delivers rows from transactions older than every in-flight one and orders
     * by (txId, id); see modules/admin/events.ts.
     */
    txId: bigint('tx_id', { mode: 'number' })
      .notNull()
      .default(sql`(pg_current_xact_id()::text)::bigint`),
    type: text('type').notNull(),
    /** Small payload: ids and display fields only. Never codes, tokens or file contents. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('admin_events_created_at_idx').on(t.createdAt),
    index('admin_events_tx_idx').on(t.txId, t.id),
  ],
);

/**
 * Event log behind the customer SSE stream. Scoped to userId.
 * Written in the same transaction as the action they describe.
 */
export const customerEvents = pgTable(
  'customer_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    txId: bigint('tx_id', { mode: 'number' })
      .notNull()
      .default(sql`(pg_current_xact_id()::text)::bigint`),
    type: text('type').notNull(),
    /** Small payload: ids, plan details, status changes and display fields only. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('customer_events_user_created_idx').on(t.userId, t.createdAt),
    index('customer_events_user_tx_idx').on(t.userId, t.txId, t.id),
  ],
);

