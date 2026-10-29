import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { createdAt, id, tsz, updatedAt } from './_shared.js';
import { dayCountingMode, durationUnit, planStatus, planTier } from './enums.js';

export const planTypes = pgTable(
  'plan_types',
  {
    id: id(),
    name: planTier('name').notNull(),
    perks: text('perks').notNull(),
    icon: text('icon').notNull().default('clock'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('plan_types_name_uq').on(t.name),
  ]
);

/** §5.5 */
export const plans = pgTable(
  'plans',
  {
    id: id(),
    title: text('title').notNull(),
    normalizedTitle: text('normalized_title').notNull(),
    icon: text('icon').notNull(),
    color: text('color').notNull(),
    tier: planTier('tier').notNull().default('BASIC'),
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
