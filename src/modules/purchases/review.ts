import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { config } from '../../config/index.js';
import type { Db, Tx } from '../../db/client.js';
import { purchaseSessions, vouchers, users, notificationJobs } from '../../db/schema/index.js';
import { recordAdminAction } from '../../lib/audit.js';
import { AppError, notFound, uniqueViolation } from '../../lib/errors.js';
import { runIdempotent } from '../../lib/idempotency.js';
import { normalizeText } from '../../lib/normalize.js';
import { emitAdminEvent } from '../admin/events.js';
import { getAdminPurchase, type PurchaseRow } from './read.js';
import type { RejectPurchaseBody, VerifyPurchaseBody } from './schemas.js';

export interface Actor { id: string; requestId: string }

/** Caller holds the customer, purchase and voucher locks. Used by review and activation. */
export async function verifyLockedPurchase(tx: Tx, actor: Actor, purchase: PurchaseRow,
  customer: typeof users.$inferSelect, body: z.output<typeof VerifyPurchaseBody>, now: Date,
  fields = { amount: 'verifiedAmountKobo', destination: 'verifiedPaymentDestinationId' }) {
  if (!['PENDING_VERIFICATION', 'VERIFIED'].includes(purchase.status)) {
    throw new AppError('INVALID_STATE', 'This purchase is not eligible for payment confirmation.');
  }
  if (purchase.latestReceiptId !== body.reviewedReceiptId) {
    throw new AppError('RECEIPT_CHANGED', 'The receipt changed after review. Fetch and review the latest version.');
  }
  if (body.verifiedAmountKobo !== purchase.expectedAmountKobo) {
    throw new AppError('PAYMENT_AMOUNT_MISMATCH', 'The bank transfer amount must match the purchase.', {
      [`body.${fields.amount}`]: ['Must match the saved purchase amount.'],
    });
  }
  const reference = normalizeText(body.verifiedPaymentReference).toUpperCase();
  if (purchase.status === 'VERIFIED') {
    if (purchase.reviewedReceiptId !== body.reviewedReceiptId || purchase.verifiedPaymentReference !== reference
      || purchase.verifiedPaymentDestinationId !== body.verifiedPaymentDestinationId
      || purchase.verifiedAmountKobo !== body.verifiedAmountKobo) {
      throw new AppError('INVALID_STATE', 'The saved bank review differs. Fetch the current review before activating.');
    }
    return;
  }
  if (body.verifiedPaymentDestinationId !== purchase.paymentInstructionSnapshot.destinationId
    && !config.paymentDestinations.some((destination) => destination.id === body.verifiedPaymentDestinationId)) {
    throw new AppError('VALIDATION_ERROR', 'Unknown receiving account.', {
      [`body.${fields.destination}`]: ['Choose a configured or saved receiving account.'],
    });
  }
  await tx.update(purchaseSessions).set({
    status: 'VERIFIED', reviewedAt: now, reviewedBy: actor.id, reviewedReceiptId: body.reviewedReceiptId,
    reviewReason: null, verifiedPaymentReference: reference,
    verifiedPaymentDestinationId: body.verifiedPaymentDestinationId, verifiedAmountKobo: body.verifiedAmountKobo,
  }).where(eq(purchaseSessions.id, purchase.id));
  await tx.update(users).set({ lastVerifiedPurchaseAt: now }).where(eq(users.id, customer.id));
  await recordAdminAction(tx, {
    adminId: actor.id, requestId: actor.requestId, action: 'PURCHASE_VERIFIED', targetType: 'purchase', targetId: purchase.id,
    changes: { status: { before: purchase.status, after: 'VERIFIED' }, receiptId: body.reviewedReceiptId,
      amountKobo: body.verifiedAmountKobo, destinationId: body.verifiedPaymentDestinationId, paymentReference: reference },
  });
  await emitAdminEvent(tx, 'PURCHASE_VERIFIED', { purchaseId: purchase.id, userId: customer.id });
}

async function lockReview(tx: Tx, id: string, receiptId: string) {
  const [found] = await tx.select({ userId: purchaseSessions.userId }).from(purchaseSessions)
    .where(eq(purchaseSessions.id, id));
  if (!found) throw notFound('Purchase');
  // Match receipt submission's user → purchase → voucher lock order.
  const [customer] = await tx.select().from(users).where(eq(users.id, found.userId)).for('no key update');
  const [purchase] = await tx.select().from(purchaseSessions).where(eq(purchaseSessions.id, id)).for('update');
  if (!customer || !purchase) throw notFound('Purchase');
  if (purchase.status !== 'PENDING_VERIFICATION') throw new AppError('INVALID_STATE', 'This purchase is not pending verification.');
  if (purchase.latestReceiptId !== receiptId) throw new AppError('RECEIPT_CHANGED', 'The receipt changed after review. Fetch and review the latest version.');
  const [voucher] = await tx.select().from(vouchers).where(eq(vouchers.purchaseSessionId, id)).for('update');
  if (!voucher || voucher.status !== 'UNUSED') throw new AppError('INVALID_STATE', 'The purchase must have an unused voucher.');
  return { customer, purchase, voucher };
}

export async function verifyPurchase(db: Db, actor: Actor, id: string, key: string, body: z.output<typeof VerifyPurchaseBody>) {
  try {
    const result = await runIdempotent(db, {
      actorId: actor.id, operation: 'verifyPurchase', key, payload: { id, ...body },
    }, async (tx) => {
      const { purchase, customer } = await lockReview(tx, id, body.reviewedReceiptId);
      await verifyLockedPurchase(tx, actor, purchase, customer, body, new Date());
      return { status: 200, body: await getAdminPurchase(tx, id), resultReference: id };
    });
    return result.body;
  } catch (error) {
    if (uniqueViolation(error) === 'purchase_sessions_verified_payment_uq') {
      throw new AppError('PAYMENT_ALREADY_USED', 'This bank transfer already supports another verified purchase.');
    }
    throw error;
  }
}

export async function rejectPurchase(db: Db, actor: Actor, id: string, key: string, body: z.output<typeof RejectPurchaseBody>) {
  const result = await runIdempotent(db, {
    actorId: actor.id, operation: 'rejectPurchase', key, payload: { id, ...body },
  }, async (tx) => {
    const { purchase, customer, voucher } = await lockReview(tx, id, body.reviewedReceiptId);
    const now = new Date();
    await tx.update(purchaseSessions).set({
      status: 'REJECTED', reviewedAt: now, reviewedBy: actor.id,
      reviewedReceiptId: body.reviewedReceiptId, reviewReason: body.reason,
    }).where(eq(purchaseSessions.id, id));
    await tx.update(vouchers).set({
      status: 'REVOKED', revokedAt: now, revokedBy: actor.id, revocationReason: body.reason,
    }).where(eq(vouchers.id, voucher.id));
    await recordAdminAction(tx, {
      adminId: actor.id, requestId: actor.requestId, action: 'PURCHASE_REJECTED', targetType: 'purchase', targetId: id,
      reason: body.reason, changes: { status: { before: purchase.status, after: 'REJECTED' }, voucherId: voucher.id },
    });
    await tx.insert(notificationJobs).values({
      eventKey: `purchase-rejected:${id}`, type: 'PURCHASE_REJECTED', userId: customer.id,
      toEmail: customer.email, recordId: id,
      payload: { purchaseId: id, reason: body.reason, support: config.support },
    });
    await emitAdminEvent(tx, 'PURCHASE_REJECTED', { purchaseId: id, userId: customer.id, voucherId: voucher.id });
    await emitAdminEvent(tx, 'VOUCHER_REVOKED', { purchaseId: id, voucherId: voucher.id });
    return { status: 200, body: await getAdminPurchase(tx, id), resultReference: id };
  });
  return result.body;
}
