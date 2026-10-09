import { and, eq, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import type { Db, Tx } from '../../db/client.js';
import { authSessions, customerInvitations, users } from '../../db/schema/index.js';
import { recordAdminAction } from '../../lib/audit.js';
import { AppError, notFound } from '../../lib/errors.js';
import { runIdempotent } from '../../lib/idempotency.js';
import { cleanText, normalizeEmail } from '../../lib/normalize.js';
import { issueCustomerInvitation } from '../auth/invitations.js';
import { lockAuthIdentity } from '../auth/locks.js';
import type { Actor } from '../purchases/review.js';
import { emitAdminEvent } from './events.js';
import { getAdminUser } from './user-read.js';
import type { AddUserBody, UpdateUserBody } from './users.js';

async function lockCustomer(tx: Tx, id: string) {
  const [customer] = await tx.select().from(users).where(eq(users.id, id)).for('no key update');
  if (!customer) throw notFound('Customer');
  if (customer.type !== 'USER') throw new AppError('FORBIDDEN', 'Admin identities are managed through restricted provisioning.');
  return customer;
}

export async function addCustomer(db: Db, actor: Actor, key: string, body: z.output<typeof AddUserBody>) {
  const result = await runIdempotent(db, { actorId: actor.id, operation: 'addUser', key, payload: body }, async (tx) => {
    const email = normalizeEmail(body.email);
    await lockAuthIdentity(tx, `email:${email}`);
    const [customer] = await tx.insert(users).values({ name: cleanText(body.name), email: body.email,
      emailNormalized: email, phone: body.phone ?? null, type: 'USER', status: 'ACTIVE' })
      .onConflictDoNothing({ target: users.emailNormalized }).returning();
    if (!customer) throw new AppError('DUPLICATE_USER_EMAIL', 'An account already uses this email address.');
    await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: 'USER_CREATED',
      targetType: 'user', targetId: customer.id, changes: { name: customer.name, email: customer.email, phone: customer.phone } });
    await emitAdminEvent(tx, 'USER_CREATED', { userId: customer.id });
    if (body.sendInvitation) await issueCustomerInvitation(tx, actor, customer);
    return { status: 201, body: await getAdminUser(tx, customer.id), resultReference: customer.id };
  });
  return result.body;
}

export async function updateCustomer(db: Db, actor: Actor, id: string, key: string, body: z.output<typeof UpdateUserBody>) {
  const result = await runIdempotent(db, { actorId: actor.id, operation: 'updateUser', key, payload: { id, ...body } }, async (tx) => {
    const customer = await lockCustomer(tx, id);
    const changes: Record<string, unknown> = {};
    const patch: Partial<typeof users.$inferInsert> = {};
    if (body.name !== undefined && cleanText(body.name) !== customer.name) {
      patch.name = cleanText(body.name); changes.name = { before: customer.name, after: patch.name };
    }
    if (body.phone !== undefined && body.phone !== customer.phone) {
      patch.phone = body.phone; changes.phone = { before: customer.phone, after: body.phone };
    }
    if (Object.keys(patch).length) {
      await tx.update(users).set(patch).where(eq(users.id, id));
      await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: 'USER_UPDATED', targetType: 'user', targetId: id, changes });
      await emitAdminEvent(tx, 'USER_UPDATED', { userId: id });
    }
    return { status: 200, body: await getAdminUser(tx, id), resultReference: id };
  });
  return result.body;
}

export async function inviteCustomer(db: Db, actor: Actor, id: string, key: string) {
  const result = await runIdempotent(db, { actorId: actor.id, operation: 'inviteCustomer', key, payload: { id } }, async (tx) => {
    await issueCustomerInvitation(tx, actor, await lockCustomer(tx, id));
    return { status: 202, body: { accepted: true as const }, resultReference: id };
  });
  return result.body;
}

export async function changeCustomerStatus(db: Db, actor: Actor, id: string, key: string, action: 'suspend' | 'reactivate' | 'deactivate', reason: string) {
  const operation = action === 'suspend' ? 'suspendUser' : action === 'reactivate' ? 'reactivateUser' : 'deleteUser';
  const result = await runIdempotent(db, { actorId: actor.id, operation, key, payload: { id, reason } }, async (tx) => {
    const customer = await lockCustomer(tx, id);
    const status = action === 'suspend' ? 'SUSPENDED' : action === 'reactivate' ? 'ACTIVE' : 'DEACTIVATED';
    if (customer.status === status) return { status: 200, body: await getAdminUser(tx, id), resultReference: id };
    if (action === 'suspend' && customer.status === 'DEACTIVATED') throw new AppError('INVALID_STATE', 'Reactivate a deactivated customer before suspending them.');
    const now = new Date();
    await tx.update(users).set({ status,
      ...(action === 'suspend' ? { suspendedAt: now, suspensionReason: reason } : {}),
      ...(action === 'deactivate' ? { deactivatedAt: now, deactivationReason: reason } : {}),
      ...(action === 'reactivate' ? { suspendedAt: null, suspensionReason: null, deactivatedAt: null, deactivationReason: null } : {}),
    }).where(eq(users.id, id));
    if (action !== 'reactivate') {
      await tx.update(authSessions).set({ revokedAt: now }).where(and(eq(authSessions.userId, id), isNull(authSessions.revokedAt)));
      await tx.update(customerInvitations).set({ revokedAt: now }).where(and(eq(customerInvitations.userId, id),
        isNull(customerInvitations.claimedAt), isNull(customerInvitations.revokedAt)));
    }
    const auditAction = action === 'suspend' ? 'USER_SUSPENDED' : action === 'reactivate' ? 'USER_REACTIVATED' : 'USER_DEACTIVATED';
    await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: auditAction,
      targetType: 'user', targetId: id, reason, changes: { status: { before: customer.status, after: status } } });
    await emitAdminEvent(tx, 'USER_STATUS_CHANGED', { userId: id, status });
    return { status: 200, body: await getAdminUser(tx, id), resultReference: id };
  });
  return result.body;
}
