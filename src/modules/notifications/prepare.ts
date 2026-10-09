import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { env } from '../../config/env.js';
import type { Tx } from '../../db/client.js';
import { authAccounts, checkIns, customerInvitations, notificationJobs, purchaseSessions, usageSessions, users, vouchers } from '../../db/schema/index.js';
import { decrypt } from '../../lib/crypto.js';
import { normalizeEmail } from '../../lib/normalize.js';
import { renderNotification } from './templates.js';

type Job = typeof notificationJobs.$inferSelect;
export class ObsoleteNotification extends Error {
  constructor(readonly code: string) { super(code); }
}
function skip(code: string): never { throw new ObsoleteNotification(code); }

/** User → purchase → voucher → session/invitation. Keep these locks through send. */
export async function prepareNotification(tx: Tx, job: Job, now: Date) {
  if (!job.userId || !job.recordId || !z.uuid().safeParse(job.recordId).success) skip('NOTIFICATION_REFERENCE_INVALID');
  const [customer] = await tx.select().from(users).where(eq(users.id, job.userId!)).for('no key update');
  if (!customer || customer.type !== 'USER' || customer.status !== 'ACTIVE'
    || normalizeEmail(job.toEmail) !== customer.emailNormalized) skip('NOTIFICATION_RECIPIENT_INACTIVE');
  const dashboardUrl = new URL('/dashboard', env.WEB_ORIGINS[0]);
  if (!['http:', 'https:'].includes(dashboardUrl.protocol) || dashboardUrl.username || dashboardUrl.password) skip('NOTIFICATION_WEB_URL_INVALID');
  const render = (content: Parameters<typeof renderNotification>[0]['content'], validUntil: Date | null = null) => ({
    email: renderNotification({ to: job.toEmail, name: customer.name, content, dashboardUrl: dashboardUrl.toString(),
      supportEmail: config.support.email, supportPhone: config.support.phone, supportWhatsapp: config.support.whatsapp }), validUntil,
  });
  if (job.type === 'ACCOUNT_INVITATION') {
    const [invitation] = await tx.select().from(customerInvitations).where(eq(customerInvitations.id, job.recordId!)).for('update');
    if (!invitation || invitation.userId !== customer.id || invitation.emailNormalized !== customer.emailNormalized
      || invitation.claimedAt || invitation.revokedAt || invitation.expiresAt <= now) skip('INVITATION_OBSOLETE');
    const [linked] = await tx.select({ id: authAccounts.id }).from(authAccounts)
      .where(and(eq(authAccounts.userId, customer.id), eq(authAccounts.provider, 'GOOGLE'))).limit(1);
    if (linked) skip('INVITATION_ALREADY_LINKED');
    const token = decrypt(invitation.encryptedToken);
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) skip('INVITATION_TOKEN_INVALID');
    const url = new URL('/invite', dashboardUrl);
    url.hash = new URLSearchParams({ token }).toString();
    return render({ kind: 'ACCOUNT_INVITATION', url: url.toString(), expiresAt: invitation.expiresAt }, invitation.expiresAt);
  }
  if (job.type === 'PURCHASE_REJECTED') {
    const [purchase] = await tx.select().from(purchaseSessions).where(eq(purchaseSessions.id, job.recordId!)).for('update');
    if (!purchase || purchase.userId !== customer.id || purchase.status !== 'REJECTED' || !purchase.reviewReason) skip('PURCHASE_REJECTION_OBSOLETE');
    return render({ kind: 'PURCHASE_REJECTED', plan: purchase.planSnapshot.title, reason: purchase.reviewReason });
  }
  if (['VOUCHER_ISSUED', 'VOUCHER_RESENT', 'VOUCHER_REVOKED', 'SESSION_ACTIVATED'].includes(job.type)) {
    const [initialSession] = job.type === 'SESSION_ACTIVATED'
      ? await tx.select().from(usageSessions).where(eq(usageSessions.id, job.recordId!)) : [];
    if (job.type === 'SESSION_ACTIVATED' && (!initialSession || initialSession.userId !== customer.id)) skip('SESSION_NOTIFICATION_OBSOLETE');
    const [found] = await tx.select().from(vouchers).where(eq(vouchers.id, initialSession?.voucherId ?? job.recordId!));
    if (!found || found.userId !== customer.id) skip('VOUCHER_NOTIFICATION_OBSOLETE');
    const [purchase] = await tx.select().from(purchaseSessions).where(eq(purchaseSessions.id, found.purchaseSessionId)).for('update');
    const [voucher] = await tx.select().from(vouchers).where(eq(vouchers.id, found.id)).for('update');
    if (!purchase || !voucher || purchase.userId !== customer.id || voucher.userId !== customer.id
      || voucher.purchaseSessionId !== purchase.id) skip('VOUCHER_NOTIFICATION_OBSOLETE');
    if (job.type === 'VOUCHER_ISSUED' || job.type === 'VOUCHER_RESENT') {
      if (voucher.status !== 'UNUSED' || !['PENDING_VERIFICATION', 'VERIFIED'].includes(purchase.status)) skip('VOUCHER_NO_LONGER_UNUSED');
      return render({ kind: job.type, code: decrypt(voucher.encryptedCode), plan: purchase.planSnapshot.title,
        awaitingReview: purchase.status === 'PENDING_VERIFICATION' });
    }
    if (job.type === 'VOUCHER_REVOKED') {
      if (voucher.status !== 'REVOKED' || purchase.status !== 'CANCELLED' || !voucher.revocationReason) skip('VOUCHER_REVOCATION_OBSOLETE');
      return render({ kind: 'VOUCHER_REVOKED', plan: purchase.planSnapshot.title, reason: voucher.revocationReason });
    }
    const [session] = await tx.select().from(usageSessions).where(eq(usageSessions.id, initialSession!.id)).for('update');
    if (!session || session.userId !== customer.id || session.voucherId !== voucher.id || session.purchaseSessionId !== purchase.id
      || session.status !== 'ACTIVE' || (session.expiresAt && session.expiresAt <= now)
      || voucher.status !== 'REDEEMED' || purchase.status !== 'VERIFIED') skip('SESSION_NOTIFICATION_OBSOLETE');
    const [arrival] = await tx.select().from(checkIns).where(eq(checkIns.usageSessionId, session.id))
      .orderBy(asc(checkIns.checkedInAt), asc(checkIns.id)).limit(1);
    if (!arrival) skip('SESSION_NOTIFICATION_OBSOLETE');
    return render({ kind: 'SESSION_ACTIVATED', plan: session.planSnapshot.title, startedAt: session.startedAt,
      accessEndsAt: arrival.accessEndsAt, expiresAt: session.expiresAt }, session.expiresAt);
  }
  // Never dispatch retained email-login/change jobs in a Google-only product.
  return skip('NOTIFICATION_TYPE_UNSUPPORTED');
}
