import { and, eq, sql } from 'drizzle-orm';
import { config } from '../../config/index.js';
import { getDb } from '../../db/client.js';
import { checkIns, deskSales, purchaseSessions, users } from '../../db/schema/index.js';
import type { HandlerContext } from '../../http/route.js';
import { recordAdminAction } from '../../lib/audit.js';
import { AppError, uniqueViolation } from '../../lib/errors.js';
import { emitAdminEvent, emitCustomerEvent } from '../../lib/events.js';
import { runIdempotent } from '../../lib/idempotency.js';
import { openingStatus } from '../../lib/time.js';
import { ordersPaidWith } from '../purchases/payment-reuse.js';
import { adminPurchaseDetail, terms } from '../purchases/writes.js';
import { checkInPurchase } from '../sessions/check-in.js';
import { adminSession, attendance } from '../sessions/read.js';
import type { DeskSaleBody } from './schemas.js';

type Body = typeof DeskSaleBody._output;

/** Where the money went, in the shape every purchase stores. Transfers use the bank account. */
function destination(body: Body, reference: string, amountKobo: number) {
  if (body.paymentMethod === 'TRANSFER') {
    const bank = config.paymentDestinations.find((d) => d.active);
    if (!bank) throw new AppError('INTERNAL_ERROR', 'No active payment destination configured.');
    return {
      destinationId: bank.id,
      bankName: bank.bankName,
      accountName: bank.accountName,
      accountNumber: bank.accountNumber,
      paymentReference: reference,
      amountKobo,
      currency: 'NGN' as const,
    };
  }
  return {
    destinationId: body.paymentMethod === 'CASH' ? 'desk-cash' : 'desk-pos',
    bankName: body.paymentMethod === 'CASH' ? 'Cash at the desk' : 'POS at the desk',
    accountName: '',
    accountNumber: '',
    paymentReference: reference,
    amountKobo,
    currency: 'NGN' as const,
  };
}

/**
 * Walk-in sale: a VERIFIED purchase, its desk record (method, amount, seller) and, with
 * `checkIn`, the started pass and today's visit. All in one transaction: if check-in is
 * refused (closed, already active, shortened time not acknowledged) nothing is sold.
 */
export async function createDeskSale(ctx: HandlerContext<undefined, undefined, Body>) {
  const body = ctx.body;
  const staffId = ctx.auth!.user.id;
  const run = () =>
    runIdempotent(
      getDb(),
      { actorId: staffId, operation: 'createDeskSale', key: ctx.idempotencyKey!, payload: body },
      async (tx) => {
        const [customer] = await tx
          .select()
          .from(users)
          .where(eq(users.id, body.userId))
          .for('update');
        if (!customer) throw new AppError('NOT_FOUND', 'Customer not found.');
        if (customer.status !== 'ACTIVE')
          throw new AppError('ACCOUNT_INACTIVE', 'Customer account is inactive.');
        const plan = await terms(tx, body.planId);
        const due = plan.priceKobo;
        // Cash may exceed the price (change is recorded); card and transfer must match it.
        if (
          body.paymentMethod === 'CASH'
            ? body.amountReceivedKobo < due
            : body.amountReceivedKobo !== due
        ) {
          throw new AppError(
            'PAYMENT_AMOUNT_MISMATCH',
            body.paymentMethod === 'CASH'
              ? 'Cash received is less than the price.'
              : 'The amount must equal the price.',
            undefined,
            { dueKobo: due },
          );
        }
        const transactionReference =
          body.paymentMethod === 'CASH' ? null : body.transactionReference!;
        const reference = `DESK-${crypto.randomUUID()}`;
        const payment = destination(body, reference, due);
        if (transactionReference) {
          // Same guard as online verification: one bank or POS payment pays for one order.
          // The desk does not say which bank account a transfer went to, so check them all,
          // taking the same per-account locks as online verification (sorted, no deadlock).
          const accounts =
            body.paymentMethod === 'TRANSFER'
              ? [...new Set(config.paymentDestinations.map((d) => d.id))].sort()
              : [payment.destinationId];
          for (const account of accounts)
            await tx.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${`payment:${account}:${transactionReference}`}, 0))`,
            );
          const [used] = await ordersPaidWith(tx, accounts, transactionReference);
          if (used)
            throw new AppError(
              'PAYMENT_ALREADY_USED',
              'This payment was already used for an order.',
            );
        }
        const now = new Date();
        const [purchase] = await tx
          .insert(purchaseSessions)
          .values({
            userId: customer.id,
            planId: plan.planId,
            planSnapshot: plan,
            paymentInstructionSnapshot: payment,
            paymentReference: reference,
            expectedAmountKobo: due,
            status: 'VERIFIED',
            submittedAt: now,
            reviewedBy: staffId,
            reviewedAt: now,
            verifiedPaymentReference: transactionReference ?? reference,
            verifiedPaymentDestinationId: payment.destinationId,
            verifiedAmountKobo: due,
          })
          .returning();
        const [sale] = await tx
          .insert(deskSales)
          .values({
            purchaseSessionId: purchase!.id,
            soldBy: staffId,
            paymentMethod: body.paymentMethod,
            amountReceivedKobo: body.amountReceivedKobo,
            changeGivenKobo: body.amountReceivedKobo - due,
            transactionReference,
          })
          .returning();
        await tx
          .update(users)
          .set({ lastPurchaseAt: now, lastVerifiedPurchaseAt: now })
          .where(eq(users.id, customer.id));
        await recordAdminAction(tx, {
          adminId: staffId,
          requestId: ctx.requestId,
          action: 'DESK_SALE_RECORDED',
          targetType: 'purchase',
          targetId: purchase!.id,
          changes: {
            paymentMethod: body.paymentMethod,
            amountReceivedKobo: body.amountReceivedKobo,
            changeGivenKobo: sale!.changeGivenKobo,
            transactionReference,
          },
        });
        const event = {
          purchaseId: purchase!.id,
          userId: customer.id,
          paymentReference: reference,
        };
        await emitAdminEvent(tx, 'DESK_SALE_RECORDED', {
          ...event,
          saleId: sale!.id,
          paymentMethod: body.paymentMethod,
        });
        await emitAdminEvent(tx, 'PURCHASE_VERIFIED', { ...event, status: 'VERIFIED' });
        await emitCustomerEvent(tx, {
          userId: customer.id,
          type: 'PURCHASE_VERIFIED',
          payload: {
            purchaseId: purchase!.id,
            paymentReference: reference,
            status: 'VERIFIED',
            planTitle: plan.title,
          },
        });

        let session = null;
        let visit = null;
        if (body.checkIn) {
          const started = await checkInPurchase(
            purchase!.id,
            staffId,
            body.acknowledgedShortenedMinutes,
            tx,
          );
          const [today] = await tx
            .select()
            .from(checkIns)
            .where(
              and(
                eq(checkIns.usageSessionId, started.session.id),
                eq(checkIns.businessDate, openingStatus(new Date(), config.schedule).date),
              ),
            );
          session = await adminSession(started.session.id, tx);
          visit = today ? attendance(today) : null;
        }
        return {
          status: 201,
          body: {
            sale: {
              id: sale!.id,
              paymentMethod: sale!.paymentMethod,
              amountReceivedKobo: sale!.amountReceivedKobo,
              changeGivenKobo: sale!.changeGivenKobo,
              transactionReference: sale!.transactionReference,
              soldBy: {
                id: ctx.auth!.user.id,
                name: ctx.auth!.user.name,
                email: ctx.auth!.user.email,
                phone: ctx.auth!.user.phone,
              },
              soldAt: sale!.createdAt.toISOString(),
            },
            purchase: await adminPurchaseDetail(tx, purchase!),
            session,
            checkIn: visit,
          },
        };
      },
    );
  try {
    return (await run()).body;
  } catch (error) {
    if (uniqueViolation(error) === 'desk_sales_reference_uq')
      throw new AppError('PAYMENT_ALREADY_USED', 'This payment was already used for an order.');
    throw error;
  }
}
