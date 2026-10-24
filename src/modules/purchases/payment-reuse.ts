import { and, eq, inArray, or } from 'drizzle-orm';
import type { Executor } from '../../db/client.js';
import { deskSales, purchaseSessions } from '../../db/schema/index.js';

/**
 * Verified orders already paid with this bank or POS reference on any of `accounts`.
 * A desk transfer does not record which bank account received it, so it matches every account.
 * Callers hold the `payment:<account>:<reference>` advisory lock for each account first.
 */
export function ordersPaidWith(db: Executor, accounts: string[], reference: string) {
  return db
    .select({
      userId: purchaseSessions.userId,
      paymentReference: purchaseSessions.paymentReference,
    })
    .from(purchaseSessions)
    .leftJoin(deskSales, eq(deskSales.purchaseSessionId, purchaseSessions.id))
    .where(
      and(
        eq(purchaseSessions.verifiedPaymentReference, reference),
        or(
          inArray(purchaseSessions.verifiedPaymentDestinationId, accounts),
          eq(deskSales.paymentMethod, 'TRANSFER'),
        ),
      ),
    );
}
