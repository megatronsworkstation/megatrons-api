import { and, eq, gte, lt } from 'drizzle-orm';
import { getDb, type Executor } from '../../db/client.js';
import { purchaseSessions } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { businessDateRange } from '../../lib/time.js';
import { keyset, toPage } from '../../lib/pagination.js';
import { receiptStorage } from '../../lib/storage.js';
import { adminPurchaseDetail, purchaseDetail } from './writes.js';
import type { ListMyPurchasesQuery } from './schemas.js';

export async function findPurchase(id: string, userId?: string, db: Executor = getDb()) {
  const [p] = await db
    .select()
    .from(purchaseSessions)
    .where(
      and(eq(purchaseSessions.id, id), userId ? eq(purchaseSessions.userId, userId) : undefined),
    );
  if (!p) throw new AppError('NOT_FOUND', 'Purchase not found.');
  return p;
}
export async function getPurchase(id: string, userId?: string) {
  const p = await findPurchase(id, userId);
  return userId ? purchaseDetail(getDb(), p) : adminPurchaseDetail(getDb(), p);
}
export async function receiptDownload(id: string, receiptId: string, userId?: string) {
  const p = await findPurchase(id, userId);
  const detail = await purchaseDetail(getDb(), p);
  if (!detail.receipts.some((r) => r.id === receiptId))
    throw new AppError('NOT_FOUND', 'Receipt not found.');
  const { purchaseReceipts } = await import('../../db/schema/index.js');
  const [r] = await getDb()
    .select()
    .from(purchaseReceipts)
    .where(eq(purchaseReceipts.id, receiptId));
  if (r!.purgedAt || !r!.storageKey)
    throw new AppError(
      'NOT_FOUND',
      'This receipt file was deleted after the pass ended. Its details are kept.',
    );
  return receiptStorage.download(r!.storageKey, r!.detectedContentType, r!.originalFilename);
}
export async function listMyPurchases(userId: string, query: typeof ListMyPurchasesQuery._output) {
  const dates = businessDateRange(query.createdFrom, query.createdTo);
  const pg = keyset({
    sortColumn: purchaseSessions.createdAt,
    idColumn: purchaseSessions.id,
    dir: query.order,
    cursor: query.cursor,
    parse: (value) => {
      const date = new Date(String(value));
      if (!Number.isFinite(date.getTime()))
        throw new AppError('VALIDATION_ERROR', 'Invalid cursor.');
      return date;
    },
  });
  const rows = await getDb()
    .select()
    .from(purchaseSessions)
    .where(
      and(
        eq(purchaseSessions.userId, userId),
        query.status ? eq(purchaseSessions.status, query.status) : undefined,
        dates.gte ? gte(purchaseSessions.createdAt, dates.gte) : undefined,
        dates.lt ? lt(purchaseSessions.createdAt, dates.lt) : undefined,
        pg.where,
      ),
    )
    .orderBy(...pg.orderBy)
    .limit(query.limit + 1);
  const page = toPage(rows, query.limit, (p) => p.createdAt);
  return {
    items: await Promise.all(page.items.map((p) => purchaseDetail(getDb(), p))),
    nextCursor: page.nextCursor,
  };
}
