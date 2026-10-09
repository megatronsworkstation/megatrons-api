import { sql } from 'drizzle-orm';
import { config } from '../../config/index.js';
import type { Db } from '../../db/client.js';
import { rateLimits } from '../../db/schema/index.js';
import { keyedHash } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';

/** Counters commit even when the caller's later business operation fails. */
export async function enforceAuthRateLimit(
  db: Db,
  input: { ip: string; operation: 'oauth' },
): Promise<void> {
  const now = Date.now();
  const windowStart = new Date(Math.floor(now / 3_600_000) * 3_600_000);
  const limit = config.auth.rateLimits.perIpPerHour;
  const [row] = await db
    .insert(rateLimits)
    .values({
      bucket: keyedHash(`auth-${input.operation}`, `ip:${input.ip}`),
      windowStart,
      count: 1,
    })
    .onConflictDoUpdate({
      target: [rateLimits.bucket, rateLimits.windowStart],
      set: { count: sql`least(${rateLimits.count} + 1, ${limit + 1})`, updatedAt: new Date() },
    })
    .returning({ count: rateLimits.count });
  if (!row || row.count > limit) {
    throw new AppError('RATE_LIMITED', 'Too many authentication attempts. Try again later.', undefined, {
      retryAfterSeconds: Math.ceil((windowStart.getTime() + 3_600_000 - now) / 1000),
    });
  }
}
