import rawConfig from '../../megatron.config.js';
import { AppConfigSchema, parseAppConfig, type AppConfig } from './app-config.js';
import { getDb, type Executor } from '../db/client.js';
import { appSettings } from '../db/schema/settings.js';
import { eq } from 'drizzle-orm';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export const config: AppConfig = parseAppConfig(rawConfig);
export type { AppConfig, Weekday } from './app-config.js';

/**
 * Settings staff can change at runtime (PATCH /v1/admin/config). Everything else, including
 * day counting (always ATTENDANCE_DAYS), comes from megatron.config.ts only.
 */
export type RuntimeSettings = Pick<
  AppConfig,
  'schedule' | 'paymentDestinations' | 'lateHourlyPolicy' | 'support' | 'paymentReferencePrefix'
>;

/** Each serverless instance re-reads app_settings this often, so edits reach every instance. */
const REFRESH_MS = 30_000;
let loadedAt = 0;
let loading: Promise<void> | undefined;

function runtimeSettings(c: AppConfig): RuntimeSettings {
  return {
    schedule: c.schedule,
    paymentDestinations: c.paymentDestinations,
    lateHourlyPolicy: c.lateHourlyPolicy,
    support: c.support,
    paymentReferencePrefix: c.paymentReferencePrefix,
  };
}

/** Stored columns that are set; unset ones fall back to megatron.config.ts. */
function storedSettings(row: typeof appSettings.$inferSelect): Partial<RuntimeSettings> {
  return Object.fromEntries(
    Object.entries({
      schedule: row.schedule,
      paymentDestinations: row.paymentDestinations,
      lateHourlyPolicy: row.lateHourlyPolicy,
      support: row.support,
      paymentReferencePrefix: row.paymentReferencePrefix,
    }).filter(([, v]) => v != null),
  );
}

/** Validates settings with the same rules as megatron.config.ts (overrides are normalized). */
function validate(settings: Partial<RuntimeSettings>) {
  return AppConfigSchema.safeParse({ ...config, ...settings });
}

function settingsRow(s: RuntimeSettings) {
  return { ...s, dayCountingMode: 'ATTENDANCE_DAYS' as const, updatedAt: new Date() };
}

async function load() {
  try {
    const db = getDb();
    const [row] = await db.select().from(appSettings).where(eq(appSettings.id, 'current'));
    if (!row) {
      await db
        .insert(appSettings)
        .values({ id: 'current', ...settingsRow(runtimeSettings(config)) })
        .onConflictDoNothing();
    } else {
      const parsed = validate(storedSettings(row));
      if (parsed.success) Object.assign(config, runtimeSettings(parsed.data));
      else logger.warn({ issues: parsed.error.issues }, 'Ignoring invalid app_settings row');
    }
    loadedAt = Date.now();
  } catch (err) {
    logger.warn({ err }, 'Could not sync runtime config from DB; using file defaults');
  }
}

export async function ensureRuntimeConfig(): Promise<void> {
  if (Date.now() - loadedAt < REFRESH_MS) return;
  loading ??= load().finally(() => {
    loading = undefined;
  });
  return loading;
}

/**
 * Merges `updates` into the stored settings under a row lock, validates the result and saves it.
 * Call inside the transaction that also records the audit entry.
 */
export async function persistRuntimeConfig(
  tx: Executor,
  updates: Partial<RuntimeSettings>,
): Promise<AppConfig> {
  const [row] = await tx
    .select()
    .from(appSettings)
    .where(eq(appSettings.id, 'current'))
    .for('update');
  const parsed = validate({ ...(row ? storedSettings(row) : {}), ...updates });
  if (!parsed.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) {
      (fieldErrors[['body', ...issue.path.map(String)].join('.')] ??= []).push(issue.message);
    }
    throw new AppError('VALIDATION_ERROR', 'Some settings are invalid.', fieldErrors);
  }
  const next = settingsRow(runtimeSettings(parsed.data));
  await tx
    .insert(appSettings)
    .values({ id: 'current', ...next })
    .onConflictDoUpdate({ target: appSettings.id, set: next });
  return parsed.data;
}

/** Applies settings saved by persistRuntimeConfig once its transaction has committed. */
export function applyRuntimeConfig(next: AppConfig) {
  Object.assign(config, runtimeSettings(next));
  loadedAt = Date.now();
}

/** Forces the next ensureRuntimeConfig call to re-read app_settings. */
export function invalidateRuntimeConfig() {
  loadedAt = 0;
}
