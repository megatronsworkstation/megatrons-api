import { and, desc, eq, gte, inArray, lt } from 'drizzle-orm';
import type { z } from 'zod';
import type { Executor } from '../../db/client.js';
import { purchaseReceipts, purchaseSessions, vouchers, usageSessions, users } from '../../db/schema/index.js';
import { notFound } from '../../lib/errors.js';
import { businessDateRange } from '../../lib/time.js';
import { timestampPage, timestampValue } from '../../lib/timestamp-page.js';
import { receiptStorage } from '../../lib/storage.js';
import { ReceiptContentType, type AdminPurchaseDetail, type ListMyPurchasesQuery, type Purchase, type PurchaseDetail,
  type ReceiptMeta, type VoucherSummary } from './schemas.js';

export type PurchaseRow = typeof purchaseSessions.$inferSelect;
export type ReceiptRow = typeof purchaseReceipts.$inferSelect;
export type VoucherRow = typeof vouchers.$inferSelect;

export function receiptMeta(row: ReceiptRow): z.output<typeof ReceiptMeta> {
  return {
    id: row.id, version: row.version, originalFilename: row.originalFilename,
    contentType: ReceiptContentType.parse(row.detectedContentType), sizeBytes: row.sizeBytes,
    uploadedAt: row.uploadedAt.toISOString(),
  };
}

export function voucherSummary(row: VoucherRow): z.output<typeof VoucherSummary> {
  return {
    id: row.id, status: row.status, codeHint: row.codeHint, issuedAt: row.issuedAt.toISOString(),
    redeemedAt: row.redeemedAt?.toISOString() ?? null, revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

export function purchaseView(row: PurchaseRow, receipt: ReceiptRow | null, voucher: VoucherRow | null,
  usageSessionId: string | null): z.output<typeof Purchase> {
  return {
    id: row.id, status: row.status, plan: row.planSnapshot,
    expectedAmountKobo: row.expectedAmountKobo, currency: 'NGN',
    paymentInstructions: row.paymentInstructionSnapshot,
    latestReceipt: receipt ? receiptMeta(receipt) : null,
    voucher: voucher ? voucherSummary(voucher) : null,
    submittedAt: row.submittedAt?.toISOString() ?? null, reviewedAt: row.reviewedAt?.toISOString() ?? null,
    rejectionReason: row.reviewReason, usageSessionId, createdAt: row.createdAt.toISOString(),
  };
}

export async function getMyPurchase(db: Executor, userId: string, id: string): Promise<z.output<typeof PurchaseDetail>> {
  const [row] = await db.select({ purchase: purchaseSessions, voucher: vouchers, sessionId: usageSessions.id })
    .from(purchaseSessions).leftJoin(vouchers, eq(vouchers.purchaseSessionId, purchaseSessions.id))
    .leftJoin(usageSessions, eq(usageSessions.voucherId, vouchers.id))
    .where(and(eq(purchaseSessions.id, id), eq(purchaseSessions.userId, userId)));
  if (!row) throw notFound('Purchase');
  const receipts = await db.select().from(purchaseReceipts)
    .where(eq(purchaseReceipts.purchaseSessionId, id)).orderBy(desc(purchaseReceipts.version));
  const latest = receipts.find((receipt) => receipt.id === row.purchase.latestReceiptId) ?? null;
  return {
    ...purchaseView(row.purchase, latest, row.voucher, row.sessionId),
    receipts: receipts.map(receiptMeta),
    canUploadReceipt: row.purchase.status === 'AWAITING_RECEIPT' ? !row.voucher
      : row.purchase.status === 'PENDING_VERIFICATION' && row.voucher?.status === 'UNUSED',
  };
}

export async function listMyPurchases(db: Executor, userId: string, query: z.output<typeof ListMyPurchasesQuery>) {
  const paging = timestampPage({
    column: purchaseSessions.createdAt, idColumn: purchaseSessions.id,
    order: query.order, cursor: query.cursor,
    scope: { operation: 'listMyPurchaseSessions', userId, status: query.status ?? null,
      from: query.createdFrom ?? null, to: query.createdTo ?? null, order: query.order },
  });
  const dates = businessDateRange(query.createdFrom, query.createdTo);
  const rows = await db.select({
    purchase: purchaseSessions, voucher: vouchers, latestReceipt: purchaseReceipts,
    sessionId: usageSessions.id, sortValue: timestampValue(purchaseSessions.createdAt),
  }).from(purchaseSessions)
    .leftJoin(vouchers, eq(vouchers.purchaseSessionId, purchaseSessions.id))
    .leftJoin(purchaseReceipts, eq(purchaseReceipts.id, purchaseSessions.latestReceiptId))
    .leftJoin(usageSessions, eq(usageSessions.voucherId, vouchers.id))
    .where(and(eq(purchaseSessions.userId, userId),
      query.status ? eq(purchaseSessions.status, query.status) : undefined,
      dates.gte ? gte(purchaseSessions.createdAt, dates.gte) : undefined,
      dates.lt ? lt(purchaseSessions.createdAt, dates.lt) : undefined, paging.where))
    .orderBy(...paging.orderBy).limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items: items.map((row) => purchaseView(row.purchase, row.latestReceipt, row.voucher, row.sessionId)),
    nextCursor: rows.length > query.limit && last ? paging.cursor(last.purchase.id, last.sortValue) : null,
  };
}

export async function getReceiptDownload(db: Executor, purchaseId: string, receiptId: string, userId?: string) {
  const [row] = await db.select({ receipt: purchaseReceipts }).from(purchaseReceipts)
    .innerJoin(purchaseSessions, eq(purchaseSessions.id, purchaseReceipts.purchaseSessionId))
    .where(and(eq(purchaseReceipts.id, receiptId), eq(purchaseSessions.id, purchaseId),
      userId ? eq(purchaseSessions.userId, userId) : undefined));
  if (!row) throw notFound('Receipt');
  const contentType = ReceiptContentType.parse(row.receipt.detectedContentType);
  return receiptStorage().download(row.receipt.storageKey, contentType, row.receipt.originalFilename);
}

export async function getAdminPurchase(db: Executor, id: string): Promise<z.output<typeof AdminPurchaseDetail>> {
  const [row] = await db.select({ purchase: purchaseSessions, customer: users }).from(purchaseSessions)
    .innerJoin(users, eq(users.id, purchaseSessions.userId)).where(eq(purchaseSessions.id, id));
  if (!row) throw notFound('Purchase');
  const detail = await getMyPurchase(db, row.customer.id, id);
  const receipts = await db.select().from(purchaseReceipts)
    .where(eq(purchaseReceipts.purchaseSessionId, id)).orderBy(desc(purchaseReceipts.version));
  const matches = receipts.length ? await db.select().from(purchaseReceipts)
    .where(inArray(purchaseReceipts.checksum, receipts.map((receipt) => receipt.checksum))) : [];
  const adminReceipts = receipts.map((receipt) => ({
    ...receiptMeta(receipt), checksum: receipt.checksum,
    duplicateOf: matches.filter((match) => match.checksum === receipt.checksum && match.purchaseSessionId !== id)
      .map((match) => ({ purchaseId: match.purchaseSessionId, receiptId: match.id })),
  }));
  const [reviewer] = row.purchase.reviewedBy ? await db.select().from(users)
    .where(eq(users.id, row.purchase.reviewedBy)) : [];
  const userRef = (user: typeof users.$inferSelect) => ({ id: user.id, name: user.name, email: user.email, phone: user.phone });
  return {
    ...detail,
    customer: userRef(row.customer), paymentReference: row.purchase.paymentReference,
    latestReceipt: adminReceipts.find((receipt) => receipt.id === row.purchase.latestReceiptId) ?? null,
    hasDuplicateReceipt: adminReceipts.some((receipt) => receipt.duplicateOf.length > 0),
    receipts: adminReceipts,
    review: {
      reviewedBy: reviewer ? userRef(reviewer) : null, reviewedAt: row.purchase.reviewedAt?.toISOString() ?? null,
      reviewedReceiptId: row.purchase.reviewedReceiptId, reason: row.purchase.reviewReason,
      verifiedPaymentReference: row.purchase.verifiedPaymentReference,
      verifiedPaymentDestinationId: row.purchase.verifiedPaymentDestinationId,
      verifiedAmountKobo: row.purchase.verifiedAmountKobo,
    },
  };
}
