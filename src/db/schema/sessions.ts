import { sql } from 'drizzle-orm';
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, tsz, updatedAt } from './_shared.js';
import { usageSessionStatus } from './enums.js';
import { purchaseSessions, vouchers } from './purchases.js';
import { users } from './users.js';
import type { PlanSnapshot } from '../../types/snapshots.js';

/** §5.10 — an activated plan. */
export const usageSessions = pgTable(
  'usage_sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    voucherId: uuid('voucher_id')
      .notNull()
      .references(() => vouchers.id),
    purchaseSessionId: uuid('purchase_session_id')
      .notNull()
      .references(() => purchaseSessions.id),
    planSnapshot: jsonb('plan_snapshot').$type<PlanSnapshot>().notNull(),
    status: usageSessionStatus('status').notNull().default('ACTIVE'),
    startedAt: tsz('started_at').notNull(),
    /** WAT business date of activation (YYYY-MM-DD). */
    startBusinessDate: date('start_business_date', { mode: 'string' }).notNull(),
    /**
     * Hard access deadline (exclusive). Hourly and one-day plans get it at activation.
     * Attendance-day plans keep it null until the final attendance date starts.
     */
    expiresAt: tsz('expires_at'),
    /** Attendance days consumed; null for hourly plans. */
    daysUsed: integer('days_used'),
    /** Set when late hourly activation was shortened and acknowledged (§4.2). */
    shortenedFromMinutes: integer('shortened_from_minutes'),
    terminatedAt: tsz('terminated_at'),
    terminatedBy: uuid('terminated_by').references(() => users.id),
    terminationReason: text('termination_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('usage_sessions_voucher_uq').on(t.voucherId),
    // §10.1 — one ACTIVE session per user. Stale ACTIVE rows past their deadline must be
    // marked EXPIRED inside the activation transaction before inserting a new one.
    uniqueIndex('usage_sessions_one_active_per_user_uq')
      .on(t.userId)
      .where(sql`${t.status} = 'ACTIVE'`),
    index('usage_sessions_status_idx').on(t.status, t.startedAt, t.id),
    index('usage_sessions_user_idx').on(t.userId, t.startedAt, t.id),
    check('usage_sessions_days_used_nonneg', sql`${t.daysUsed} is null or ${t.daysUsed} >= 0`),
  ],
);

/** §5.11 — one attendance record per session per WAT date. */
export const checkIns = pgTable(
  'check_ins',
  {
    id: id(),
    usageSessionId: uuid('usage_session_id')
      .notNull()
      .references(() => usageSessions.id),
    businessDate: date('business_date', { mode: 'string' }).notNull(),
    checkedInAt: tsz('checked_in_at').notNull(),
    checkedInBy: uuid('checked_in_by')
      .notNull()
      .references(() => users.id),
    /** That date's permitted end of access (min of session expiry and closing). */
    accessEndsAt: tsz('access_ends_at').notNull(),
    /** Closing time from the schedule in force at check-in (§4.7). */
    closingAt: tsz('closing_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('check_ins_session_date_uq').on(t.usageSessionId, t.businessDate),
    index('check_ins_business_date_idx').on(t.businessDate, t.checkedInAt, t.id),
  ],
);
