import rawConfig from '../../megatron.config.js';
import { parseAppConfig, type AppConfig } from './app-config.js';
import { getDb } from '../db/client.js';
import { appSettings } from '../db/schema/settings.js';
import { eq } from 'drizzle-orm';
import { logger } from '../lib/logger.js';

export const config: AppConfig = parseAppConfig(rawConfig);
export type { AppConfig, Weekday } from './app-config.js';

let configLoaded = false;

export async function ensureRuntimeConfig(): Promise<void> {
  if (configLoaded) return;
  try {
    const db = getDb();
    const [row] = await db.select().from(appSettings).where(eq(appSettings.id, 'current'));
    if (row) {
      if (row.schedule) config.schedule = row.schedule as any;
      if (row.paymentDestinations) config.paymentDestinations = row.paymentDestinations as any;
      if (row.dayCountingMode) config.dayCountingMode = row.dayCountingMode as any;
      if (row.lateHourlyPolicy) config.lateHourlyPolicy = row.lateHourlyPolicy as any;
      if (row.support) config.support = row.support as any;
      if (row.paymentReferencePrefix) config.paymentReferencePrefix = row.paymentReferencePrefix;
    } else {
      // Seed initial current row from file defaults
      await db
        .insert(appSettings)
        .values({
          id: 'current',
          schedule: config.schedule,
          paymentDestinations: config.paymentDestinations,
          dayCountingMode: config.dayCountingMode,
          lateHourlyPolicy: config.lateHourlyPolicy,
          support: config.support,
          paymentReferencePrefix: config.paymentReferencePrefix,
        })
        .onConflictDoNothing();
    }
    configLoaded = true;
  } catch (err) {
    logger.warn({ err }, 'Could not sync runtime config from DB; using file defaults');
  }
}

export async function persistRuntimeConfig(updates: Partial<AppConfig>): Promise<void> {
  const db = getDb();

  // Merge into in-memory config
  if (updates.schedule) config.schedule = updates.schedule;
  if (updates.paymentDestinations) config.paymentDestinations = updates.paymentDestinations;
  if (updates.dayCountingMode) config.dayCountingMode = updates.dayCountingMode;
  if (updates.lateHourlyPolicy) config.lateHourlyPolicy = updates.lateHourlyPolicy;
  if (updates.support) config.support = updates.support;
  if (updates.paymentReferencePrefix) config.paymentReferencePrefix = updates.paymentReferencePrefix;

  // Persist to Postgres
  await db
    .insert(appSettings)
    .values({
      id: 'current',
      schedule: config.schedule,
      paymentDestinations: config.paymentDestinations,
      dayCountingMode: config.dayCountingMode,
      lateHourlyPolicy: config.lateHourlyPolicy,
      support: config.support,
      paymentReferencePrefix: config.paymentReferencePrefix,
    })
    .onConflictDoUpdate({
      target: appSettings.id,
      set: {
        schedule: config.schedule,
        paymentDestinations: config.paymentDestinations,
        dayCountingMode: config.dayCountingMode,
        lateHourlyPolicy: config.lateHourlyPolicy,
        support: config.support,
        paymentReferencePrefix: config.paymentReferencePrefix,
        updatedAt: new Date(),
      },
    });

  configLoaded = true;
}
