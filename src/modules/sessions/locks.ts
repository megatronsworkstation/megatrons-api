import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../db/client.js';
import { purchaseSessions, usageSessions, users, vouchers } from '../../db/schema/index.js';
import { voucherCodeHash } from '../../lib/crypto.js';
import { AppError, notFound } from '../../lib/errors.js';

/** All receipt/review/session writers take user → purchase → voucher → session locks. */
export async function lockVoucherGraph(tx: Tx, idOrCode: string, requireActive = true) {
  const lookup = z.uuid().safeParse(idOrCode).success ? eq(vouchers.id, idOrCode) : eq(vouchers.codeHash, voucherCodeHash(idOrCode));
  const [found] = await tx.select().from(vouchers).where(lookup);
  if (!found) throw notFound('Voucher');
  // IDs never change. This serializes customer writes while allowing the key-share
  // locks taken by request-key/auth-session foreign keys to coexist.
  const [customer] = await tx.select().from(users).where(eq(users.id, found.userId)).for('no key update');
  const [purchase] = await tx.select().from(purchaseSessions).where(eq(purchaseSessions.id, found.purchaseSessionId)).for('update');
  const [voucher] = await tx.select().from(vouchers).where(eq(vouchers.id, found.id)).for('update');
  if (!customer || !purchase || !voucher) throw notFound('Voucher');
  if (purchase.userId !== customer.id || voucher.userId !== customer.id || voucher.purchaseSessionId !== purchase.id) {
    throw new AppError('INVALID_STATE', 'Voucher ownership is inconsistent. Contact support.');
  }
  if (requireActive && customer.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'This customer account is suspended or deactivated.');
  return { customer, purchase, voucher };
}

export async function lockSessionGraph(tx: Tx, id: string, requireActive = true) {
  const [found] = await tx.select().from(usageSessions).where(eq(usageSessions.id, id));
  if (!found) throw notFound('Session');
  const graph = await lockVoucherGraph(tx, found.voucherId, requireActive);
  const [session] = await tx.select().from(usageSessions).where(eq(usageSessions.id, id)).for('update');
  if (!session || session.userId !== graph.customer.id || session.purchaseSessionId !== graph.purchase.id
    || session.voucherId !== graph.voucher.id) throw new AppError('INVALID_STATE', 'Session ownership is inconsistent.');
  return { ...graph, session };
}
