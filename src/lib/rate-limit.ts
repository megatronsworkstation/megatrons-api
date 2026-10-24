import { sql } from 'drizzle-orm';
import type { Executor } from '../db/client.js';
import { rateLimits } from '../db/schema/index.js';
import { AppError } from './errors.js';

/**
 * Fixed-window counter in rate_limits (shared by every instance). Throws RATE_LIMITED once
 * `bucket` has been hit more than `limit` times in the current window. Cron prunes old windows.
 */
export async function hitRateLimit(db: Executor, bucket: string, limit: number, windowMs: number) {
  const windowStart = new Date(Math.floor(Date.now() / windowMs) * windowMs);
  const [row] = await db
    .insert(rateLimits)
    .values({ bucket, windowStart, count: 1 })
    .onConflictDoUpdate({
      target: [rateLimits.bucket, rateLimits.windowStart],
      set: { count: sql`${rateLimits.count} + 1`, updatedAt: new Date() },
    })
    .returning({ count: rateLimits.count });
  if (row!.count > limit) throw new AppError('RATE_LIMITED', 'Too many attempts. Try again later.');
}
