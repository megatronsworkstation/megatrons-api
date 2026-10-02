import { and, eq } from 'drizzle-orm';
import { config } from '../config/index.js';
import type { Db, Tx } from '../db/client.js';
import { requestKeys } from '../db/schema/index.js';
import { sha256Hex } from './crypto.js';
import { AppError } from './errors.js';
import { stableStringify } from './normalize.js';

export interface IdempotentResult<T> {
  status: number;
  body: T;
  /** Optional id of the record created, e.g. a purchase id. */
  resultReference?: string;
}

export interface IdempotencyScope {
  actorId: string;
  operation: string;
  key: string;
  /** Route params + body; the stored hash detects key reuse with different input. */
  payload: unknown;
}

export const requestHash = (payload: unknown) => sha256Hex(stableStringify(payload));

/**
 * Runs `fn` at most once per (actor, operation, key) (§7, §10.3).
 *
 * The key row is inserted in the same transaction as the business write, so:
 * - a failed write rolls the key back and the client can retry with the same key;
 * - a concurrent duplicate blocks on the unique key until the first commits, then
 *   replays the saved response;
 * - the same key with different input returns IDEMPOTENCY_KEY_REUSED.
 */
export async function runIdempotent<T>(
  db: Db,
  scope: IdempotencyScope,
  fn: (tx: Tx) => Promise<IdempotentResult<T>>,
): Promise<IdempotentResult<T> & { replayed: boolean }> {
  const hash = requestHash(scope.payload);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.requestKeyTtlDays * 86_400_000);
  const keyWhere = and(
    eq(requestKeys.actorId, scope.actorId),
    eq(requestKeys.operation, scope.operation),
    eq(requestKeys.key, scope.key),
  );

  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(requestKeys)
      .values({
        actorId: scope.actorId,
        operation: scope.operation,
        key: scope.key,
        requestHash: hash,
        expiresAt,
      })
      .onConflictDoNothing()
      .returning({ key: requestKeys.key });

    if (inserted.length === 0) {
      const [existing] = await tx.select().from(requestKeys).where(keyWhere).for('update');
      if (!existing)
        throw new AppError('REQUEST_IN_PROGRESS', 'Request is being processed. Retry shortly.');

      if (existing.expiresAt > now) {
        if (existing.requestHash !== hash) {
          throw new AppError(
            'IDEMPOTENCY_KEY_REUSED',
            'This request key was already used with different input.',
          );
        }
        return {
          status: existing.responseStatus ?? 200,
          body: existing.responseBody as T,
          resultReference: existing.resultReference ?? undefined,
          replayed: true,
        };
      }
      // Expired key: reuse the row for this new request.
      await tx
        .update(requestKeys)
        .set({
          requestHash: hash,
          status: 'IN_PROGRESS',
          responseStatus: null,
          responseBody: null,
          resultReference: null,
          createdAt: now,
          expiresAt,
        })
        .where(keyWhere);
    }

    const result = await fn(tx);
    await tx
      .update(requestKeys)
      .set({
        status: 'COMPLETED',
        responseStatus: result.status,
        responseBody: result.body as unknown,
        resultReference: result.resultReference ?? null,
      })
      .where(keyWhere);
    return { ...result, replayed: false };
  });
}
