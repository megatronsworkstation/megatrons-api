import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { Timestamp } from '../../http/schemas.js';
import { logger } from '../../lib/logger.js';

/** Supabase Free includes 1 GB of file storage per organization. */
export const SUPABASE_FREE_STORAGE_BYTES = 1_073_741_824;

export const StorageUsage = z
  .object({
    driver: z.enum(['s3', 'supabase']),
    receiptsBytes: z.int().meta({ description: 'Receipt files still stored (not purged)' }),
    receiptsCount: z.int(),
    totalBytes: z.int().nullable().meta({
      description:
        'All files in the Supabase project, every bucket (storage.objects). Null with S3 or when it cannot be read.',
    }),
    limitBytes: z.int().nullable().meta({
      description:
        'STORAGE_LIMIT_BYTES; defaults to 1 GiB (Supabase Free) with the supabase driver',
    }),
    updatedAt: Timestamp,
  })
  .meta({ id: 'StorageUsage' });

/** Sum of every object's size in the project, read from the storage schema of DATABASE_URL. */
async function supabaseTotalBytes() {
  try {
    const db = getDb();
    const [probe] = (
      await db.execute<{ present: boolean }>(
        sql`select to_regclass('storage.objects') is not null as present`,
      )
    ).rows;
    if (!probe?.present) return null;
    const [row] = (
      await db.execute<{ bytes: string }>(
        sql`select coalesce(sum((metadata->>'size')::bigint), 0) as bytes from storage.objects`,
      )
    ).rows;
    return Number(row!.bytes);
  } catch (err) {
    logger.warn({ err }, 'Could not read storage.objects for storage usage');
    return null;
  }
}

export async function storageUsage() {
  const driver = env.RECEIPT_STORAGE ?? 's3';
  const [receipts] = (
    await getDb().execute<{ n: string; bytes: string | null }>(
      sql`select count(*) as n, sum(size_bytes) as bytes from purchase_receipts where purged_at is null`,
    )
  ).rows;
  return {
    driver,
    receiptsBytes: Number(receipts!.bytes ?? 0),
    receiptsCount: Number(receipts!.n),
    totalBytes: driver === 'supabase' ? await supabaseTotalBytes() : null,
    limitBytes:
      env.STORAGE_LIMIT_BYTES ?? (driver === 'supabase' ? SUPABASE_FREE_STORAGE_BYTES : null),
    updatedAt: new Date().toISOString(),
  };
}

export function registerStorageUsageRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/storage/usage',
    operationId: 'getStorageUsage',
    summary: 'File storage used by receipts and by the whole project',
    description:
      'Aggregate queries only; nothing is listed through the storage API. Receipt figures come from receipt rows. `totalBytes` sums `storage.objects` in the Supabase database (all buckets, which is what the plan quota counts).',
    tags: ['Admin · Storage'],
    auth: 'admin',
    response: { status: 200, description: 'Storage usage', schema: StorageUsage },
    handler: async () => storageUsage(),
  });
}
