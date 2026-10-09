import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../../db/client.js';
import { adminActions, checkIns, purchaseSessions, usageSessions, users, vouchers } from '../../db/schema/index.js';
import { voucherCodeHash } from '../../lib/crypto.js';
import { notFound } from '../../lib/errors.js';
import { voucherSummary } from '../purchases/read.js';
import { userRef } from '../sessions/model.js';
import type { AdminVoucherDetail } from './schemas.js';

export async function getAdminVoucher(db: Executor, idOrCode: string): Promise<z.output<typeof AdminVoucherDetail>> {
  const lookup = z.uuid().safeParse(idOrCode).success ? eq(vouchers.id, idOrCode) : eq(vouchers.codeHash, voucherCodeHash(idOrCode));
  const [row] = await db.select({ voucher: vouchers, customer: users, purchase: purchaseSessions, sessionId: usageSessions.id })
    .from(vouchers).innerJoin(users, eq(users.id, vouchers.userId))
    .innerJoin(purchaseSessions, eq(purchaseSessions.id, vouchers.purchaseSessionId))
    .leftJoin(usageSessions, eq(usageSessions.voucherId, vouchers.id)).where(lookup);
  if (!row) throw notFound('Voucher');
  const history: z.output<typeof AdminVoucherDetail>['history'] = [
    { at: row.voucher.issuedAt.toISOString(), event: 'ISSUED', by: null, reason: null },
  ];
  if (row.voucher.redeemedAt) {
    const [first] = row.sessionId ? await db.select({ admin: users }).from(checkIns)
      .innerJoin(users, eq(users.id, checkIns.checkedInBy)).where(eq(checkIns.usageSessionId, row.sessionId))
      .orderBy(asc(checkIns.checkedInAt)).limit(1) : [];
    history.push({ at: row.voucher.redeemedAt.toISOString(), event: 'REDEEMED', by: first ? userRef(first.admin) : null, reason: null });
  }
  if (row.voucher.revokedAt) {
    const [admin] = row.voucher.revokedBy ? await db.select().from(users).where(eq(users.id, row.voucher.revokedBy)) : [];
    history.push({ at: row.voucher.revokedAt.toISOString(), event: 'REVOKED', by: admin ? userRef(admin) : null, reason: row.voucher.revocationReason });
  }
  const resends = await db.select({ action: adminActions, admin: users }).from(adminActions)
    .innerJoin(users, eq(users.id, adminActions.adminId)).where(and(eq(adminActions.targetType, 'voucher'),
      eq(adminActions.targetId, row.voucher.id), eq(adminActions.action, 'VOUCHER_RESENT')));
  for (const resend of resends) history.push({ at: resend.action.createdAt.toISOString(), event: 'RESENT', by: userRef(resend.admin), reason: resend.action.reason });
  history.sort((a, b) => a.at.localeCompare(b.at));
  return { ...voucherSummary(row.voucher), customer: userRef(row.customer), purchaseId: row.purchase.id,
    purchaseStatus: row.purchase.status, plan: row.purchase.planSnapshot, usageSessionId: row.sessionId,
    revocationReason: row.voucher.revocationReason, history };
}
