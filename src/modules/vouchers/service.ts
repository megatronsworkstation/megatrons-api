import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { config } from '../../config/index.js';
import type { Db } from '../../db/client.js';
import { notificationJobs, purchaseSessions, vouchers } from '../../db/schema/index.js';
import { recordAdminAction } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { runIdempotent } from '../../lib/idempotency.js';
import { emitAdminEvent } from '../admin/events.js';
import type { Actor } from '../purchases/review.js';
import { lockVoucherGraph } from '../sessions/locks.js';
import { getAdminVoucher } from './admin-read.js';

export async function resendVoucher(db: Db, actor: Actor, id: string, key: string) {
  const result = await runIdempotent(db, { actorId: actor.id, operation: 'resendVoucher', key, payload: { id } }, async (tx) => {
    const { voucher, purchase, customer } = await lockVoucherGraph(tx, id);
    if (voucher.status !== 'UNUSED' || !['PENDING_VERIFICATION', 'VERIFIED'].includes(purchase.status)) {
      throw new AppError('INVALID_STATE', 'Only an unused voucher for a pending or verified purchase can be resent.');
    }
    const [job] = await tx.insert(notificationJobs).values({ eventKey: `voucher-resend:${uuidv7()}`, type: 'VOUCHER_RESENT',
      userId: customer.id, toEmail: customer.email, recordId: id,
      payload: { voucherId: id, purchaseId: purchase.id, name: customer.name, plan: purchase.planSnapshot.title } }).returning();
    await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: 'VOUCHER_RESENT',
      targetType: 'voucher', targetId: id, changes: { notificationJobId: job!.id } });
    await emitAdminEvent(tx, 'VOUCHER_RESENT', { voucherId: id, purchaseId: purchase.id, userId: customer.id });
    return { status: 202, body: { accepted: true as const }, resultReference: job!.id };
  });
  return result.body;
}

export async function revokeVoucher(db: Db, actor: Actor, id: string, key: string, reason: string) {
  const result = await runIdempotent(db, { actorId: actor.id, operation: 'revokeVoucher', key, payload: { id, reason } }, async (tx) => {
    const { voucher, purchase, customer } = await lockVoucherGraph(tx, id, false);
    if (voucher.status === 'REDEEMED') throw new AppError('VOUCHER_REDEEMED', 'End the existing session to revoke access.');
    if (voucher.status === 'REVOKED') throw new AppError('VOUCHER_REVOKED', 'This voucher has already been revoked.');
    if (!['PENDING_VERIFICATION', 'VERIFIED'].includes(purchase.status)) throw new AppError('INVALID_STATE', 'This purchase is not eligible for cancellation.');
    const now = new Date();
    await tx.update(vouchers).set({ status: 'REVOKED', revokedAt: now, revokedBy: actor.id, revocationReason: reason })
      .where(eq(vouchers.id, id));
    // Retain bank evidence and its unique reference: cancellation does not reuse the transfer.
    await tx.update(purchaseSessions).set({ status: 'CANCELLED', reviewReason: reason }).where(eq(purchaseSessions.id, purchase.id));
    await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: 'VOUCHER_REVOKED',
      targetType: 'voucher', targetId: id, reason, changes: { purchaseId: purchase.id,
        purchaseStatus: { before: purchase.status, after: 'CANCELLED' } } });
    await tx.insert(notificationJobs).values({ eventKey: `voucher-revoked:${id}`, type: 'VOUCHER_REVOKED',
      userId: customer.id, toEmail: customer.email, recordId: id,
      payload: { voucherId: id, purchaseId: purchase.id, reason, support: config.support } });
    await emitAdminEvent(tx, 'VOUCHER_REVOKED', { voucherId: id, purchaseId: purchase.id, userId: customer.id });
    return { status: 200, body: await getAdminVoucher(tx, id), resultReference: id };
  });
  return result.body;
}
