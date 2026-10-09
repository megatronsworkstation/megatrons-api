import { and, eq, gt, isNull } from 'drizzle-orm';
import { config } from '../../config/index.js';
import type { Db, Tx } from '../../db/client.js';
import { authAccounts, customerInvitations, notificationJobs, users } from '../../db/schema/index.js';
import { recordAdminAction } from '../../lib/audit.js';
import { encrypt, keyedHash, randomToken } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { emitAdminEvent } from '../admin/events.js';
import type { Actor } from '../purchases/review.js';

/** Caller holds the customer lock. Tokens are never returned or stored in outbox/audit DTOs. */
export async function issueCustomerInvitation(tx: Tx, actor: Actor, customer: typeof users.$inferSelect) {
  if (customer.type !== 'USER' || customer.status !== 'ACTIVE') throw new AppError('INVALID_STATE', 'Only an active customer can receive an invitation.');
  const [linked] = await tx.select({ id: authAccounts.id }).from(authAccounts)
    .where(and(eq(authAccounts.userId, customer.id), eq(authAccounts.provider, 'GOOGLE'))).limit(1);
  if (linked) throw new AppError('INVALID_STATE', 'This customer already has Google sign-in.');
  const now = new Date();
  await tx.update(customerInvitations).set({ revokedAt: now }).where(and(eq(customerInvitations.userId, customer.id),
    isNull(customerInvitations.claimedAt), isNull(customerInvitations.revokedAt)));
  const token = randomToken();
  const [invitation] = await tx.insert(customerInvitations).values({ userId: customer.id,
    emailNormalized: customer.emailNormalized, tokenHash: keyedHash('customer-invitation', token), encryptedToken: encrypt(token),
    createdBy: actor.id, createdAt: now, expiresAt: new Date(now.getTime() + config.auth.invitationTtlDays * 86_400_000) }).returning();
  await tx.insert(notificationJobs).values({ eventKey: `account-invitation:${invitation!.id}`, type: 'ACCOUNT_INVITATION',
    userId: customer.id, toEmail: customer.email, recordId: invitation!.id,
    payload: { invitationId: invitation!.id, userId: customer.id, name: customer.name } });
  await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: 'CUSTOMER_INVITED',
    targetType: 'user', targetId: customer.id, changes: { invitationId: invitation!.id, expiresAt: invitation!.expiresAt.toISOString() } });
  await emitAdminEvent(tx, 'CUSTOMER_INVITED', { userId: customer.id, invitationId: invitation!.id });
}

/** Admission only. The callback checks all conditions again under locks. */
export async function resolveCustomerInvitation(db: Db, token: string) {
  const [row] = await db.select({ invitation: customerInvitations, customer: users }).from(customerInvitations)
    .innerJoin(users, eq(users.id, customerInvitations.userId)).where(and(
      eq(customerInvitations.tokenHash, keyedHash('customer-invitation', token)),
      isNull(customerInvitations.claimedAt), isNull(customerInvitations.revokedAt), gt(customerInvitations.expiresAt, new Date())));
  if (!row || row.customer.type !== 'USER' || row.customer.emailNormalized !== row.invitation.emailNormalized) {
    throw new AppError('AUTH_CHALLENGE_INVALID', 'This invitation is invalid or expired. Request a new invitation.');
  }
  if (row.customer.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'This customer account is inactive.');
  return row.invitation;
}
