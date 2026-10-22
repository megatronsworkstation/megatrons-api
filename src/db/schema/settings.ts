import { jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import { createdAt, updatedAt } from './_shared.js';
import type { AppConfig } from '../../config/app-config.js';

export const appSettings = pgTable('app_settings', {
  id: text('id').primaryKey().default('current'),
  schedule: jsonb('schedule').$type<AppConfig['schedule']>(),
  paymentDestinations: jsonb('payment_destinations').$type<AppConfig['paymentDestinations']>(),
  dayCountingMode: text('day_counting_mode'),
  lateHourlyPolicy: text('late_hourly_policy'),
  support: jsonb('support').$type<AppConfig['support']>(),
  paymentReferencePrefix: text('payment_reference_prefix'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
