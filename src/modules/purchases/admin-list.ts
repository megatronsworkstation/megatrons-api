import { and, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Executor } from '../../db/client.js';
import { purchaseReceipts, purchaseSessions, usageSessions, users, vouchers } from '../../db/schema/index.js';
import { dateFilter, literalSearch } from '../../lib/list-filters.js';
import { timestampPage, timestampValue } from '../../lib/timestamp-page.js';
import { purchaseView, receiptMeta } from './read.js';
import type { AdminListPurchasesQuery } from './schemas.js';

export async function listAdminPurchases(db: Executor, adminId: string, query: z.output<typeof AdminListPurchasesQuery>) {
  const column = purchaseSessions[query.sort];
  const { cursor: _cursor, limit: _limit, ...filters } = query;
  const paging = timestampPage({ column, idColumn: purchaseSessions.id, nullable: query.sort !== 'createdAt',
    order: query.order, cursor: query.cursor, scope: { operation: 'listPurchaseSessions', adminId, ...filters } });
  const search = literalSearch(query.search);
  const rows = await db.select({ purchase: purchaseSessions, customer: users, voucher: vouchers,
    duplicate: sql<boolean>`exists(select 1 from purchase_receipts as own_receipt
      where own_receipt.purchase_session_id = ${purchaseSessions.id} and exists(select 1 from purchase_receipts as other_receipt
        where other_receipt.checksum = own_receipt.checksum and other_receipt.purchase_session_id <> own_receipt.purchase_session_id))`,
    receipt: purchaseReceipts, sessionId: usageSessions.id, sortValue: timestampValue(column) })
    .from(purchaseSessions).innerJoin(users, eq(users.id, purchaseSessions.userId))
    .leftJoin(vouchers, eq(vouchers.purchaseSessionId, purchaseSessions.id))
    .leftJoin(purchaseReceipts, eq(purchaseReceipts.id, purchaseSessions.latestReceiptId))
    .leftJoin(usageSessions, eq(usageSessions.voucherId, vouchers.id))
    .where(and(paging.where,
      query.status ? eq(purchaseSessions.status, query.status) : undefined,
      query.userId ? eq(purchaseSessions.userId, query.userId) : undefined,
      query.planId ? eq(purchaseSessions.planId, query.planId) : undefined,
      search ? or(ilike(users.name, search), ilike(users.email, search), ilike(purchaseSessions.paymentReference, search)) : undefined,
      dateFilter(purchaseSessions.submittedAt, query.submittedFrom, query.submittedTo),
      dateFilter(purchaseSessions.reviewedAt, query.reviewedFrom, query.reviewedTo)))
    .orderBy(...paging.orderBy).limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const checksums = items.flatMap((row) => row.receipt ? [row.receipt.checksum] : []);
  const matches = checksums.length ? await db.select({ id: purchaseReceipts.id, purchaseId: purchaseReceipts.purchaseSessionId, checksum: purchaseReceipts.checksum })
    .from(purchaseReceipts).where(inArray(purchaseReceipts.checksum, checksums)) : [];
  const last = items.at(-1);
  return { items: items.map((row) => {
    const duplicates = row.receipt ? matches.filter((match) => match.checksum === row.receipt!.checksum && match.purchaseId !== row.purchase.id)
      .map((match) => ({ purchaseId: match.purchaseId, receiptId: match.id })) : [];
    return { ...purchaseView(row.purchase, row.receipt, row.voucher, row.sessionId),
      customer: { id: row.customer.id, name: row.customer.name, email: row.customer.email, phone: row.customer.phone },
      paymentReference: row.purchase.paymentReference,
      latestReceipt: row.receipt ? { ...receiptMeta(row.receipt), checksum: row.receipt.checksum, duplicateOf: duplicates } : null,
      hasDuplicateReceipt: row.duplicate };
  }), nextCursor: rows.length > query.limit && last ? paging.cursor(last.purchase.id, last.sortValue) : null };
}
