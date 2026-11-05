import { and, eq, inArray } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import {
  deskSales,
  nombaIncomingPayments,
  purchaseSessions,
  users,
} from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import type { ReceiptData } from './schemas.js';

export function formatReceiptNumber(no: number): string {
  return `MW-${String(no).padStart(6, '0')}`;
}

export async function getReceiptData(
  purchaseId: string,
  userId?: string,
): Promise<typeof ReceiptData._output> {
  const db = getDb();

  const [p] = await db
    .select()
    .from(purchaseSessions)
    .where(eq(purchaseSessions.id, purchaseId));

  if (!p) {
    throw new AppError('NOT_FOUND', 'Purchase session not found.');
  }

  if (userId && p.userId !== userId) {
    throw new AppError('NOT_FOUND', 'Purchase session not found.');
  }

  if (p.status !== 'VERIFIED') {
    throw new AppError('INVALID_STATE', 'Receipt is only available for verified purchases.');
  }

  // Load all items in this order
  const orderItems = await db
    .select()
    .from(purchaseSessions)
    .where(
      and(
        eq(purchaseSessions.userId, p.userId),
        eq(purchaseSessions.paymentReference, p.paymentReference),
      ),
    );

  // Load customer
  const [customer] = await db
    .select()
    .from(users)
    .where(eq(users.id, p.userId));

  // Load any Nomba incoming payment matched to this order reference
  const [nombaPayment] = await db
    .select()
    .from(nombaIncomingPayments)
    .where(
      eq(nombaIncomingPayments.reconciledPaymentReference, p.paymentReference),
    )
    .limit(1);

  // Load any desk sale
  const [deskSale] = await db
    .select()
    .from(deskSales)
    .where(
      inArray(
        deskSales.purchaseSessionId,
        orderItems.map((item) => item.id),
      ),
    )
    .limit(1);

  const totalAmountKobo = orderItems.reduce(
    (sum, item) => sum + item.expectedAmountKobo,
    0,
  );
  const amount = Math.round(totalAmountKobo / 100);

  const items = orderItems.map((item) => {
    const plan = item.planSnapshot as {
      title?: string;
      name?: string;
      category?: string;
      durationValue?: number;
      durationUnit?: string;
    };
    const title = plan.title || plan.name || 'Workspace Pass';
    const tag = plan.category || 'PASS';
    const detail =
      plan.durationValue && plan.durationUnit
        ? `${plan.durationValue} ${plan.durationUnit.toLowerCase()}`
        : null;
    return { tag, title, detail };
  });

  const receiptNo = p.receiptNo ?? 1;
  const receiptNumber = formatReceiptNumber(receiptNo);

  let method: 'transfer' | 'cash' | 'pos' = 'transfer';
  let senderName = customer?.name || customer?.email || 'Customer';
  let senderBank: string | null = null;
  let sessionId: string | null = null;

  if (deskSale) {
    if (deskSale.paymentMethod === 'CASH') {
      method = 'cash';
      senderName = 'Cash';
    } else if (deskSale.paymentMethod === 'POS') {
      method = 'pos';
      sessionId = deskSale.transactionReference;
    } else {
      method = 'transfer';
      sessionId = deskSale.transactionReference;
    }
  } else if (nombaPayment) {
    method = 'transfer';
    if (nombaPayment.senderName) senderName = nombaPayment.senderName;
    if (nombaPayment.senderBankName) senderBank = nombaPayment.senderBankName;
    sessionId = nombaPayment.transactionId;
  } else {
    method = 'transfer';
    sessionId = p.verifiedPaymentReference || null;
  }

  const paidAt =
    nombaPayment?.paidAt ??
    deskSale?.createdAt ??
    p.reviewedAt ??
    p.submittedAt ??
    p.createdAt;

  return {
    receiptNo,
    receiptNumber,
    bookedFor: null,
    customerName: customer?.name || customer?.email || 'Customer',
    customerEmail: customer?.email ?? null,
    customerPhone: customer?.phone ?? null,
    amount,
    amountKobo: totalAmountKobo,
    discountAmount: null,
    voucherPercentOff: null,
    summary: items.map((i) => i.title).join(', '),
    items,
    seatPackage: items[0]?.title ?? null,
    senderName,
    senderBank,
    method,
    sessionId,
    reference: p.paymentReference,
    paidAt: paidAt.toISOString(),
  };
}
