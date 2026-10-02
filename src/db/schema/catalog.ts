import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, tsz, updatedAt } from './_shared.js';
import { dayCountingMode, durationUnit, perkStatus, planStatus } from './enums.js';

/** §5.5 */
export const plans = pgTable(
  'plans',
  {
    id: id(),
    title: text('title').notNull(),
    normalizedTitle: text('normalized_title').notNull(),
    icon: text('icon').notNull(),
    color: text('color').notNull(),
    priceKobo: bigint('price_kobo', { mode: 'number' }).notNull(),
    currency: text('currency').notNull().default('NGN'),
    durationValue: integer('duration_value').notNull(),
    durationUnit: durationUnit('duration_unit').notNull(),
    /** Required for DAYS plans with durationValue > 1; null for hourly plans. */
    dayCountingMode: dayCountingMode('day_counting_mode'),
    status: planStatus('status').notNull().default('ACTIVE'),
    archivedAt: tsz('archived_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('plans_active_title_uq')
      .on(t.normalizedTitle)
      .where(sql`${t.status} = 'ACTIVE'`),
    index('plans_status_idx').on(t.status, t.createdAt, t.id),
    check('plans_price_positive', sql`${t.priceKobo} > 0`),
    check('plans_duration_positive', sql`${t.durationValue} > 0`),
    check('plans_currency_ngn', sql`${t.currency} = 'NGN'`),
    check(
      'plans_day_mode_required',
      sql`(${t.durationUnit} = 'HOURS' and ${t.dayCountingMode} is null)
       or (${t.durationUnit} = 'DAYS' and (${t.durationValue} = 1 or ${t.dayCountingMode} is not null))`,
    ),
  ],
);

/** §5.6 */
export const perks = pgTable(
  'perks',
  {
    id: id(),
    /** Stable machine key, e.g. FAST_INTERNET. Immutable after creation. */
    key: text('key').notNull(),
    label: text('label').notNull(),
    normalizedLabel: text('normalized_label').notNull(),
    status: perkStatus('status').notNull().default('ACTIVE'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('perks_key_uq').on(t.key),
    uniqueIndex('perks_normalized_label_uq').on(t.normalizedLabel),
  ],
);

export const planPerks = pgTable(
  'plan_perks',
  {
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id),
    perkId: uuid('perk_id')
      .notNull()
      .references(() => perks.id),
    position: integer('position').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.planId, t.perkId] }), index('plan_perks_perk_idx').on(t.perkId)],
);
