import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { Executor } from '../../db/client.js';
import { purchaseSessions, usageSessions, users, vouchers } from '../../db/schema/index.js';
import { dateFilter } from '../../lib/list-filters.js';
import { timestampPage, timestampValue } from '../../lib/timestamp-page.js';
import { voucherSummary } from '../purchases/read.js';
import { userRef } from '../sessions/model.js';
import type { AdminListVouchersQuery } from './schemas.js';

export async function listAdminVouchers(db: Executor, adminId: string, query: z.output<typeof AdminListVouchersQuery>) {
  const { cursor: _cursor, limit: _limit, ...filters } = query;
  const paging = timestampPage({ column: vouchers.issuedAt, idColumn: vouchers.id, order: query.order, cursor: query.cursor,
    scope: { operation: 'adminListVouchers', adminId, ...filters } });
  const rows = await db.select({ voucher: vouchers, purchase: purchaseSessions, customer: users,
    sessionId: usageSessions.id, sortValue: timestampValue(vouchers.issuedAt) }).from(vouchers)
    .innerJoin(users, eq(users.id, vouchers.userId)).innerJoin(purchaseSessions, eq(purchaseSessions.id, vouchers.purchaseSessionId))
    .leftJoin(usageSessions, eq(usageSessions.voucherId, vouchers.id))
    .where(and(paging.where, query.status ? eq(vouchers.status, query.status) : undefined,
      query.userId ? eq(vouchers.userId, query.userId) : undefined,
      query.planId ? eq(purchaseSessions.planId, query.planId) : undefined,
      dateFilter(vouchers.issuedAt, query.issuedFrom, query.issuedTo)))
    .orderBy(...paging.orderBy).limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return { items: items.map((row) => ({ ...voucherSummary(row.voucher), customer: userRef(row.customer),
    purchaseId: row.purchase.id, purchaseStatus: row.purchase.status, plan: row.purchase.planSnapshot,
    usageSessionId: row.sessionId, revocationReason: row.voucher.revocationReason })),
    nextCursor: rows.length > query.limit && last ? paging.cursor(last.voucher.id, last.sortValue) : null };
}
