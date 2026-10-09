import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../../db/client.js';
import { purchaseSessions, usageSessions, vouchers } from '../../db/schema/index.js';
import { decrypt, voucherCodeHash } from '../../lib/crypto.js';
import { notFound } from '../../lib/errors.js';
import { timestampPage, timestampValue } from '../../lib/timestamp-page.js';
import { voucherSummary, type PurchaseRow, type VoucherRow } from '../purchases/read.js';
import type { ListMyVouchersQuery, Voucher, VoucherDetail } from './schemas.js';

function view(row: { voucher: VoucherRow; purchase: PurchaseRow; sessionId: string | null }): z.output<typeof Voucher> {
  return {
    ...voucherSummary(row.voucher), purchaseId: row.purchase.id, purchaseStatus: row.purchase.status,
    plan: row.purchase.planSnapshot, usageSessionId: row.sessionId,
    revocationReason: row.voucher.revocationReason,
  };
}

export async function listMyVouchers(db: Executor, userId: string, query: z.output<typeof ListMyVouchersQuery>) {
  const paging = timestampPage({
    column: vouchers.issuedAt, idColumn: vouchers.id, order: query.order, cursor: query.cursor,
    scope: { operation: 'listVouchers', userId, status: query.status ?? null, order: query.order },
  });
  const rows = await db.select({ voucher: vouchers, purchase: purchaseSessions,
    sessionId: usageSessions.id, sortValue: timestampValue(vouchers.issuedAt) }).from(vouchers)
    .innerJoin(purchaseSessions, eq(purchaseSessions.id, vouchers.purchaseSessionId))
    .leftJoin(usageSessions, eq(usageSessions.voucherId, vouchers.id))
    .where(and(eq(vouchers.userId, userId), eq(purchaseSessions.userId, userId),
      query.status ? eq(vouchers.status, query.status) : undefined, paging.where))
    .orderBy(...paging.orderBy).limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items: items.map(view),
    nextCursor: rows.length > query.limit && last ? paging.cursor(last.voucher.id, last.sortValue) : null,
  };
}

export async function getMyVoucher(db: Executor, userId: string, idOrCode: string): Promise<z.output<typeof VoucherDetail>> {
  const lookup = z.uuid().safeParse(idOrCode).success ? eq(vouchers.id, idOrCode)
    : eq(vouchers.codeHash, voucherCodeHash(idOrCode));
  const [row] = await db.select({ voucher: vouchers, purchase: purchaseSessions, sessionId: usageSessions.id })
    .from(vouchers).innerJoin(purchaseSessions, eq(purchaseSessions.id, vouchers.purchaseSessionId))
    .leftJoin(usageSessions, eq(usageSessions.voucherId, vouchers.id))
    .where(and(lookup, eq(vouchers.userId, userId), eq(purchaseSessions.userId, userId)));
  if (!row) throw notFound('Voucher');
  const revoked = row.voucher.status === 'REVOKED';
  return {
    ...view(row), code: revoked ? null : decrypt(row.voucher.encryptedCode),
    note: revoked ? 'This voucher was revoked. Contact support if you need help.'
      : row.voucher.status === 'REDEEMED' ? 'This voucher has been used. See your session for access details.'
        : row.purchase.status === 'VERIFIED' ? 'Payment has been verified. Present this voucher to check in.'
          : 'Payment will be verified when you check in.',
  };
}
