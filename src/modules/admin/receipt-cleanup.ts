import { and, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb, type Executor } from '../../db/client.js';
import { purchaseReceipts } from '../../db/schema/index.js';
import type { ApiRouter, HandlerContext } from '../../http/route.js';
import { Timestamp } from '../../http/schemas.js';
import { recordAdminAction } from '../../lib/audit.js';
import { runIdempotent } from '../../lib/idempotency.js';
import { receiptStorage } from '../../lib/storage.js';

/** Receipts are kept at least this long after a pass ends. */
export const MIN_RETENTION_DAYS = 90;
const BATCH = 100;
/** Stay well inside the serverless function limit; a repeat run carries on from here. */
export const cleanupTiming = { budgetMs: 20_000 };

const OlderThanDays = z
  .int()
  .min(MIN_RETENTION_DAYS)
  .max(3650)
  .meta({ description: `Days since the pass ended. At least ${MIN_RETENTION_DAYS}.` });

export const CleanupPreviewQuery = z.object({
  olderThanDays: z.coerce.number().pipe(OlderThanDays).default(MIN_RETENTION_DAYS),
});
export const CleanupRunBody = z.object({
  olderThanDays: OlderThanDays,
  reason: z.string().trim().min(3).max(500).optional(),
});

export const CleanupPreview = z
  .object({
    olderThanDays: z.int(),
    cutoff: Timestamp,
    receipts: z.int().meta({ description: 'Receipt files that a run would delete' }),
    bytes: z.int(),
    orders: z.int(),
    oldestEndedAt: Timestamp.nullable(),
    purgedSoFar: z.int().meta({ description: 'Receipt files deleted by earlier runs' }),
    purgedBytesSoFar: z.int(),
  })
  .meta({ id: 'ReceiptCleanupPreview' });

export const CleanupResult = z
  .object({
    olderThanDays: z.int(),
    cutoff: Timestamp,
    deleted: z.int(),
    bytes: z.int(),
    failed: z
      .int()
      .meta({ description: 'Files storage refused to delete; a later run retries them' }),
    remaining: z.int().meta({
      description:
        'Eligible files still left (failures, or the run hit its time limit). Run again.',
    }),
  })
  .meta({ id: 'ReceiptCleanupResult' });

/**
 * Receipt versions of orders whose every pass ended before `cutoff` and that still have a file.
 * A pass ends when it is EXPIRED or TERMINATED, or ACTIVE past its deadline; its end is
 * terminatedAt, else expiresAt, else the last visit's closing time. Orders that are pending,
 * verified but not started, still running, rejected or cancelled never qualify.
 */
function eligibleReceipts(cutoff: Date, now: Date) {
  return sql`
    with item as (
      select p.id, p.user_id, p.payment_reference, p.status,
        p.latest_receipt_id, p.reviewed_receipt_id,
        case
          when s.status in ('EXPIRED', 'TERMINATED')
            or (s.status = 'ACTIVE' and s.expires_at <= ${now})
          then coalesce(
            s.terminated_at,
            s.expires_at,
            (select max(c.closing_at) from check_ins c where c.usage_session_id = s.id)
          )
        end as ended_at
      from purchase_sessions p
      left join usage_sessions s on s.purchase_session_id = p.id
    ),
    finished as (
      select user_id, payment_reference, max(ended_at) as ended_at
      from item
      group by user_id, payment_reference
      having bool_and(status = 'VERIFIED' and ended_at is not null) and max(ended_at) < ${cutoff}
    )
    select distinct r.id, r.size_bytes, f.user_id, f.payment_reference, f.ended_at
    from finished f
    join item i on i.user_id = f.user_id and i.payment_reference = f.payment_reference
    join purchase_receipts r
      on r.purchase_session_id = i.id or r.id = i.latest_receipt_id or r.id = i.reviewed_receipt_id
    where r.purged_at is null`;
}

const cutoffFor = (days: number, now: Date) => new Date(now.getTime() - days * 86_400_000);

export async function previewCleanup(olderThanDays: number, db: Executor = getDb()) {
  const now = new Date();
  const cutoff = cutoffFor(olderThanDays, now);
  const [summary] = (
    await db.execute<{
      receipts: string;
      bytes: string | null;
      orders: string;
      oldest: Date | string | null;
    }>(sql`
      select count(*) as receipts, sum(size_bytes) as bytes,
        count(distinct (user_id, payment_reference)) as orders, min(ended_at) as oldest
      from (${eligibleReceipts(cutoff, now)}) eligible`)
  ).rows;
  const [purged] = (
    await db.execute<{ n: string; bytes: string | null }>(
      sql`select count(*) as n, sum(size_bytes) as bytes from purchase_receipts where purged_at is not null`,
    )
  ).rows;
  return {
    olderThanDays,
    cutoff: cutoff.toISOString(),
    receipts: Number(summary!.receipts),
    bytes: Number(summary!.bytes ?? 0),
    orders: Number(summary!.orders),
    oldestEndedAt: summary!.oldest ? new Date(summary!.oldest).toISOString() : null,
    purgedSoFar: Number(purged!.n),
    purgedBytesSoFar: Number(purged!.bytes ?? 0),
  };
}

/**
 * Deletes eligible files in batches by receipt id. Each batch locks its rows (others skip them),
 * deletes the files, then marks only the deleted ones purged; failures stay for the next run.
 * Rows and metadata are kept. Safe to repeat: purged rows are never selected again.
 */
export async function runCleanup(olderThanDays: number) {
  const db = getDb();
  const now = new Date();
  const cutoff = cutoffFor(olderThanDays, now);
  const deadline = Date.now() + cleanupTiming.budgetMs;
  let after = '00000000-0000-0000-0000-000000000000';
  let deleted = 0;
  let bytes = 0;
  let failed = 0;
  while (Date.now() < deadline) {
    const ids = (
      await db.execute<{ id: string }>(sql`
        select id from (${eligibleReceipts(cutoff, now)}) eligible
        where id > ${after} order by id limit ${BATCH}`)
    ).rows.map((r) => r.id);
    if (!ids.length) break;
    after = ids[ids.length - 1]!;
    await db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: purchaseReceipts.id,
          storageKey: purchaseReceipts.storageKey,
          sizeBytes: purchaseReceipts.sizeBytes,
        })
        .from(purchaseReceipts)
        .where(and(inArray(purchaseReceipts.id, ids), isNull(purchaseReceipts.purgedAt)))
        .for('update', { skipLocked: true });
      if (!rows.length) return;
      let result: { deleted: string[]; failed: string[] };
      try {
        result = await receiptStorage.deleteMany(rows.map((r) => r.storageKey!));
      } catch {
        result = { deleted: [], failed: rows.map((r) => r.storageKey!) };
      }
      const gone = new Set(result.deleted);
      const purged = rows.filter((r) => gone.has(r.storageKey!));
      if (purged.length)
        await tx
          .update(purchaseReceipts)
          .set({ purgedAt: new Date(), storageKey: null })
          .where(
            inArray(
              purchaseReceipts.id,
              purged.map((r) => r.id),
            ),
          );
      deleted += purged.length;
      bytes += purged.reduce((sum, r) => sum + r.sizeBytes, 0);
      failed += rows.length - purged.length;
    });
  }
  const { receipts: remaining } = await previewCleanup(olderThanDays, db);
  return { olderThanDays, cutoff: cutoff.toISOString(), deleted, bytes, failed, remaining };
}

export function registerReceiptCleanupRoutes(api: ApiRouter) {
  const tags = ['Admin · Storage'];
  const description = [
    'Receipt files of orders whose passes all ended (expired, terminated, or past their deadline) more than `olderThanDays` ago, measured from the real end: terminatedAt, else expiresAt, else the last visit’s closing time.',
    'Never included: pending orders, verified orders not started yet, running passes, rejected and cancelled orders, and anything newer than the cutoff. `olderThanDays` is at least 90.',
    'Receipt rows and their details are kept; `purgedAt` is set and download links answer NOT_FOUND.',
  ].join('\n\n');

  api.route({
    method: 'get',
    path: '/storage/receipts/cleanup',
    operationId: 'previewReceiptCleanup',
    summary: 'Preview deleting old receipt files',
    description,
    tags,
    auth: 'admin',
    query: CleanupPreviewQuery,
    response: { status: 200, description: 'What a run would delete', schema: CleanupPreview },
    handler: async ({ query }) => previewCleanup(query.olderThanDays),
  });

  api.route({
    method: 'post',
    path: '/storage/receipts/cleanup',
    operationId: 'runReceiptCleanup',
    summary: 'Delete old receipt files',
    description: [
      description,
      'Deletes in batches and counts storage failures without stopping. Each run is audited with the staff member, cutoff, counts and reason. Safe to repeat; if `remaining` is above 0, run again.',
    ].join('\n\n'),
    tags,
    auth: 'admin',
    idempotent: true,
    body: CleanupRunBody,
    response: { status: 200, description: 'Files deleted', schema: CleanupResult },
    handler: async (ctx: HandlerContext<undefined, undefined, typeof CleanupRunBody._output>) =>
      (
        await runIdempotent(
          getDb(),
          {
            actorId: ctx.auth!.user.id,
            operation: 'runReceiptCleanup',
            key: ctx.idempotencyKey!,
            payload: ctx.body,
          },
          async (tx) => {
            const result = await runCleanup(ctx.body.olderThanDays);
            await recordAdminAction(tx, {
              adminId: ctx.auth!.user.id,
              requestId: ctx.requestId,
              action: 'RECEIPTS_PURGED',
              targetType: 'storage',
              targetId: 'receipts',
              reason: ctx.body.reason ?? null,
              changes: result,
            });
            return { status: 200, body: result };
          },
        )
      ).body,
  });
}
