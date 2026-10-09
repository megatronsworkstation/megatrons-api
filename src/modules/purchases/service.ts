import { and, desc, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { v7 as uuidv7 } from 'uuid';
import { config } from '../../config/index.js';
import type { Db, Tx } from '../../db/client.js';
import { plans, planTypes, purchaseReceipts, purchaseSessions, receiptObjectReservations, vouchers, users, notificationJobs } from '../../db/schema/index.js';
import { decrypt, encrypt, generateVoucherCode, randomCode, voucherCodeHash } from '../../lib/crypto.js';
import { AppError, notFound } from '../../lib/errors.js';
import { runIdempotent } from '../../lib/idempotency.js';
import { receiptStorage } from '../../lib/storage.js';
import { emitAdminEvent } from '../admin/events.js';
import { getMyPurchase, voucherSummary } from './read.js';
import type { VoucherIssued, VoucherSummary } from './schemas.js';
import type { ReceiptFile } from './upload.js';

async function lockedCustomer(tx: Tx, userId: string) {
  const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('no key update');
  if (!user) throw notFound('Customer');
  if (user.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'This account is suspended or deactivated.');
  return user;
}

export async function startPurchase(db: Db, userId: string, planId: string, key: string) {
  const result = await runIdempotent(db, {
    actorId: userId, operation: 'startPlanPurchase', key, payload: { planId },
  }, async (tx) => {
    await lockedCustomer(tx, userId);
    const [plan] = await tx.select().from(plans).where(eq(plans.id, planId)).for('share');
    if (!plan) throw notFound('Plan');
    if (plan.status !== 'ACTIVE' || !Number.isSafeInteger(plan.priceKobo)
      || (plan.durationUnit === 'HOURS' && plan.durationValue > 24)
      || (plan.durationUnit === 'DAYS' && plan.durationValue > 1 && plan.dayCountingMode !== 'ATTENDANCE_DAYS')) {
      throw new AppError('PLAN_UNAVAILABLE', 'This plan is unavailable for new purchases.');
    }
    const [type] = await tx.select().from(planTypes).where(eq(planTypes.name, plan.tier)).for('share');
    const planSnapshot = {
      planId: plan.id, title: plan.title, icon: plan.icon, color: plan.color,
      priceKobo: plan.priceKobo, currency: 'NGN' as const,
      durationValue: plan.durationValue, durationUnit: plan.durationUnit, dayCountingMode: plan.dayCountingMode,
      perks: (type?.perks ?? '').split(',').map((label) => label.trim()).filter(Boolean)
        .map((label) => ({ key: label, label })),
    };
    const destination = config.paymentDestinations.find((account) => account.active)!;
    for (let attempt = 0; attempt < 3; attempt++) {
      const paymentReference = `${config.paymentReferencePrefix}-${randomCode(12)}`;
      const [purchase] = await tx.insert(purchaseSessions).values({
        userId, planId, planSnapshot, expectedAmountKobo: plan.priceKobo, paymentReference,
        paymentInstructionSnapshot: {
          destinationId: destination.id, bankName: destination.bankName,
          accountName: destination.accountName, accountNumber: destination.accountNumber,
          paymentReference, amountKobo: plan.priceKobo, currency: 'NGN',
        },
      }).onConflictDoNothing({ target: purchaseSessions.paymentReference }).returning();
      if (purchase) return {
        status: 201, body: await getMyPurchase(tx, userId, purchase.id), resultReference: purchase.id,
      };
    }
    throw new AppError('REQUEST_IN_PROGRESS', 'Could not allocate a payment reference. Retry shortly.');
  });
  return result.body;
}

type StoredSubmission = Omit<z.output<typeof VoucherIssued>, 'voucher'> & {
  voucher: z.output<typeof VoucherSummary> & { encryptedCode: string };
};

export async function submitReceipt(db: Db, userId: string, purchaseId: string, key: string, file: ReceiptFile) {
  // This commit precedes the business transaction and PUT. Its journal survives a rollback or process exit.
  const receiptId = uuidv7();
  const objectKey = `receipts/${purchaseId}/${receiptId}`;
  await db.insert(receiptObjectReservations).values({ id: receiptId, storageKey: objectKey,
    expiresAt: new Date(Date.now() + config.jobs.receiptObjectTtlHours * 3_600_000) });
  let uploadedKey: string | undefined;
  try {
    const result = await runIdempotent<StoredSubmission>(db, {
      actorId: userId, operation: 'uploadPlanPurchaseReceipt', key,
      payload: { purchaseId, checksum: file.checksum, sizeBytes: file.data.length,
        filename: file.filename, contentType: file.contentType },
    }, async (tx) => {
      const customer = await lockedCustomer(tx, userId);
      const [purchase] = await tx.select().from(purchaseSessions)
        .where(and(eq(purchaseSessions.id, purchaseId), eq(purchaseSessions.userId, userId))).for('update');
      if (!purchase) throw notFound('Purchase');
      if (!['AWAITING_RECEIPT', 'PENDING_VERIFICATION'].includes(purchase.status)) {
        throw new AppError('INVALID_STATE', 'This purchase is not accepting receipts.');
      }
      const [existingVoucher] = await tx.select().from(vouchers)
        .where(eq(vouchers.purchaseSessionId, purchaseId)).for('update');
      const isFirstReceipt = purchase.status === 'AWAITING_RECEIPT';
      if ((isFirstReceipt && existingVoucher) || (!isFirstReceipt && !existingVoucher)
        || (existingVoucher && existingVoucher.status !== 'UNUSED')) {
        throw new AppError('INVALID_STATE', 'The purchase voucher is not eligible for receipt submission.');
      }
      const [latest] = await tx.select({ version: purchaseReceipts.version }).from(purchaseReceipts)
        .where(eq(purchaseReceipts.purchaseSessionId, purchaseId)).orderBy(desc(purchaseReceipts.version)).limit(1);
      const [reservation] = await tx.select().from(receiptObjectReservations)
        .where(eq(receiptObjectReservations.id, receiptId)).for('update');
      if (!reservation || reservation.expiresAt <= new Date()) throw new AppError('INVALID_STATE', 'The receipt upload reservation expired. Retry with a fresh request.');
      uploadedKey = objectKey;
      await receiptStorage().put(uploadedKey, file.data, file.contentType);
      const now = new Date();
      const [receipt] = await tx.insert(purchaseReceipts).values({
        id: receiptId, purchaseSessionId: purchaseId, version: (latest?.version ?? 0) + 1,
        storageKey: uploadedKey, originalFilename: file.filename,
        detectedContentType: file.contentType, sizeBytes: file.data.length,
        checksum: file.checksum, uploadedBy: userId,
      }).returning();
      // The reference and journal removal share a commit; an uncertain commit is reconciled by cron.
      await tx.delete(receiptObjectReservations).where(eq(receiptObjectReservations.id, receiptId));
      let voucher = existingVoucher;
      if (isFirstReceipt) {
        const code = generateVoucherCode();
        [voucher] = await tx.insert(vouchers).values({
          purchaseSessionId: purchaseId, userId, codeHash: voucherCodeHash(code),
          encryptedCode: encrypt(code), codeHint: code.slice(-4),
        }).returning();
        await tx.update(users).set({ lastPurchaseAt: now }).where(eq(users.id, userId));
        await tx.insert(notificationJobs).values({
          eventKey: `voucher-issued:${voucher!.id}`, type: 'VOUCHER_ISSUED', userId,
          toEmail: customer.email, recordId: voucher!.id,
          payload: { voucherId: voucher!.id, purchaseId, name: customer.name, plan: purchase.planSnapshot.title },
        });
      }
      await tx.update(purchaseSessions).set({
        status: 'PENDING_VERIFICATION', latestReceiptId: receipt!.id,
        submittedAt: purchase.submittedAt ?? now,
      }).where(eq(purchaseSessions.id, purchaseId));
      await emitAdminEvent(tx, isFirstReceipt ? 'PURCHASE_SUBMITTED' : 'RECEIPT_REPLACED', {
        purchaseId, receiptId, receiptVersion: receipt!.version, userId,
      });
      return {
        status: 201, resultReference: purchaseId,
        body: {
          purchase: await getMyPurchase(tx, userId, purchaseId),
          voucher: { ...voucherSummary(voucher!), encryptedCode: voucher!.encryptedCode },
          isFirstReceipt,
          message: 'Your voucher has been issued. Payment will be verified when you check in.',
        },
      };
    });
    const { encryptedCode, ...summary } = result.body.voucher;
    return { ...result.body, voucher: { ...summary, code: decrypt(encryptedCode) } };
  } catch (error) {
    if (uploadedKey) {
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`set local statement_timeout = '5s'`);
          // A missing/locked journal can mean commit is still in flight or already succeeded.
          // Lock it before reconciliation; a plain read could miss an uncommitted receipt.
          const [reservation] = await tx.select({ id: receiptObjectReservations.id }).from(receiptObjectReservations)
            .where(eq(receiptObjectReservations.id, receiptId)).for('update', { skipLocked: true });
          if (!reservation) return;
          const [saved] = await tx.select({ id: purchaseReceipts.id }).from(purchaseReceipts)
            .where(eq(purchaseReceipts.storageKey, uploadedKey!));
          if (!saved) await receiptStorage().delete(uploadedKey!);
          // Keep the journal until expiry: a timed-out PUT may still finish remotely after this DELETE.
        });
      } catch {
        // The durable journal lets cron retry cleanup after reconciliation/storage failure.
      }
    }
    throw error;
  } finally {
    if (!uploadedKey) {
      // Replays/validation failures never attempted a PUT for this reservation.
      await db.delete(receiptObjectReservations).where(eq(receiptObjectReservations.id, receiptId)).catch(() => undefined);
    }
  }
}
