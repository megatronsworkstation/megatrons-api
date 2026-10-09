import { and, asc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { config } from '../../config/index.js';
import type { Db, Tx } from '../../db/client.js';
import { checkIns, notificationJobs, usageSessions, vouchers } from '../../db/schema/index.js';
import { recordAdminAction } from '../../lib/audit.js';
import { normalizeVoucherCode } from '../../lib/crypto.js';
import { AppError, uniqueViolation } from '../../lib/errors.js';
import { runIdempotent } from '../../lib/idempotency.js';
import { businessDate, openingStatus } from '../../lib/time.js';
import { emitAdminEvent } from '../admin/events.js';
import { verifyLockedPurchase, type Actor } from '../purchases/review.js';
import type { VerifyPurchaseBody } from '../purchases/schemas.js';
import { lockSessionGraph, lockVoucherGraph } from './locks.js';
import { adminSessionView, checkInView, effectiveStatus, proposedAccess, requireShortenedAcknowledgement, sessionKind } from './model.js';
import { getAdminSession } from './read.js';
import type { CheckInExistingResult, ConfirmAndCheckInBody, ConfirmAndCheckInResult } from './schemas.js';

type VoucherGraph = Awaited<ReturnType<typeof lockVoucherGraph>>;
type SessionGraph = Awaited<ReturnType<typeof lockSessionGraph>>;

async function remainingActiveSession(tx: Tx, userId: string, now: Date) {
  const [active] = await tx.select().from(usageSessions)
    .where(and(eq(usageSessions.userId, userId), eq(usageSessions.status, 'ACTIVE'))).for('update');
  if (active && effectiveStatus(active, now) === 'EXPIRED') {
    await tx.update(usageSessions).set({ status: 'EXPIRED' }).where(eq(usageSessions.id, active.id));
    await emitAdminEvent(tx, 'SESSION_EXPIRED', { usageSessionId: active.id, userId });
    return null;
  }
  return active ?? null;
}

async function activateLocked(tx: Tx, actor: Actor, graph: VoucherGraph,
  evidence: z.output<typeof VerifyPurchaseBody>, acknowledgedMinutes?: number): Promise<z.output<typeof ConfirmAndCheckInResult>> {
  const { voucher, customer, purchase } = graph;
  if (voucher.status === 'REVOKED') throw new AppError('VOUCHER_REVOKED', 'This voucher has been revoked.');
  const [existing] = await tx.select().from(usageSessions).where(eq(usageSessions.voucherId, voucher.id)).for('update');
  let now = new Date(); // Recompute after acquiring the locks, not when the request arrived.
  if (voucher.status === 'REDEEMED') {
    if (!existing) throw new AppError('INVALID_STATE', 'This redeemed voucher has no session. Contact support.');
    if (purchase.status !== 'VERIFIED') throw new AppError('INVALID_STATE', 'This session has no completed bank review.');
    await verifyLockedPurchase(tx, actor, purchase, customer, evidence, now,
      { amount: 'receivedAmountKobo', destination: 'paymentDestinationId' });
    const [first] = await tx.select().from(checkIns).where(eq(checkIns.usageSessionId, existing.id))
      .orderBy(asc(checkIns.businessDate)).limit(1);
    const [today] = await tx.select().from(checkIns).where(and(eq(checkIns.usageSessionId, existing.id), eq(checkIns.businessDate, businessDate(now))));
    if (!first) throw new AppError('INVALID_STATE', 'This session has no activation attendance. Contact support.');
    return { alreadyActivated: true, session: adminSessionView(existing, customer, today ?? null, now), checkIn: checkInView(first) };
  }
  if (existing) throw new AppError('INVALID_STATE', 'This voucher already has a session.');
  if (await remainingActiveSession(tx, customer.id, now)) {
    throw new AppError('USER_HAS_ACTIVE_SESSION', 'This customer already has a session with remaining validity.');
  }
  let access = proposedAccess(purchase.planSnapshot, now);
  requireShortenedAcknowledgement(access, acknowledgedMinutes);
  await verifyLockedPurchase(tx, actor, purchase, customer, evidence, now,
    { amount: 'receivedAmountKobo', destination: 'paymentDestinationId' });
  // A payment-reference uniqueness check may wait on another transaction. Recheck
  // time and acknowledgement after that wait, before granting the saved access.
  now = new Date();
  access = proposedAccess(purchase.planSnapshot, now);
  requireShortenedAcknowledgement(access, acknowledgedMinutes);
  const [session] = await tx.insert(usageSessions).values({
    userId: customer.id, voucherId: voucher.id, purchaseSessionId: purchase.id,
    planSnapshot: purchase.planSnapshot, startedAt: now, startBusinessDate: businessDate(now),
    expiresAt: access.expiresAt ? new Date(access.expiresAt) : null,
    daysUsed: access.kind === 'HOURLY' ? null : 1,
    shortenedFromMinutes: access.shortened ? access.requestedMinutes : null,
  }).returning();
  await tx.update(vouchers).set({ status: 'REDEEMED', redeemedAt: now }).where(eq(vouchers.id, voucher.id));
  const [arrival] = await tx.insert(checkIns).values({
    usageSessionId: session!.id, businessDate: businessDate(now), checkedInAt: now, checkedInBy: actor.id,
    accessEndsAt: new Date(access.expiresAt ?? access.closesAt), closingAt: new Date(access.closesAt),
  }).returning();
  await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: 'SESSION_STARTED',
    targetType: 'session', targetId: session!.id, changes: { voucherId: voucher.id, purchaseId: purchase.id,
      checkInId: arrival!.id, expiresAt: access.expiresAt, shortenedFromMinutes: session!.shortenedFromMinutes } });
  await tx.insert(notificationJobs).values({ eventKey: `session-activated:${session!.id}`, type: 'SESSION_ACTIVATED',
    userId: customer.id, toEmail: customer.email, recordId: session!.id,
    payload: { sessionId: session!.id, purchaseId: purchase.id, name: customer.name, plan: purchase.planSnapshot.title,
      startedAt: now.toISOString(), expiresAt: access.expiresAt, accessEndsAt: arrival!.accessEndsAt.toISOString() } });
  await emitAdminEvent(tx, 'SESSION_STARTED', { usageSessionId: session!.id, purchaseId: purchase.id, userId: customer.id });
  await emitAdminEvent(tx, 'CHECK_IN_RECORDED', { usageSessionId: session!.id, checkInId: arrival!.id,
    userId: customer.id, businessDate: arrival!.businessDate });
  return { alreadyActivated: false, session: adminSessionView(session!, customer, arrival!, now), checkIn: checkInView(arrival!) };
}

function rethrowActivationError(error: unknown): never {
  const constraint = uniqueViolation(error);
  if (constraint === 'purchase_sessions_verified_payment_uq') throw new AppError('PAYMENT_ALREADY_USED', 'This bank transfer already supports another verified purchase.');
  if (constraint === 'usage_sessions_one_active_per_user_uq') throw new AppError('USER_HAS_ACTIVE_SESSION', 'This customer already has a session with remaining validity.');
  throw error;
}

export async function confirmAndCheckIn(db: Db, actor: Actor, key: string, body: z.output<typeof ConfirmAndCheckInBody>) {
  try {
    const result = await runIdempotent(db, { actorId: actor.id, operation: 'confirmAndCheckIn', key, payload: body }, async (tx) => {
      const graph = await lockVoucherGraph(tx, body.voucherId);
      const response = await activateLocked(tx, actor, graph, {
        reviewedReceiptId: body.reviewedReceiptId, verifiedPaymentReference: body.verifiedPaymentReference,
        verifiedPaymentDestinationId: body.paymentDestinationId, verifiedAmountKobo: body.receivedAmountKobo,
      }, body.acknowledgedShortenedMinutes);
      return { status: 201, body: response, resultReference: response.session.id };
    });
    return result.body;
  } catch (error) { rethrowActivationError(error); }
}

async function attendLocked(tx: Tx, actor: Actor, graph: SessionGraph): Promise<z.output<typeof CheckInExistingResult>> {
  const { session, customer, voucher, purchase } = graph;
  const now = new Date();
  if (session.status === 'TERMINATED') throw new AppError('SESSION_TERMINATED', 'This session has been ended by staff.');
  if (effectiveStatus(session, now) === 'EXPIRED') throw new AppError('SESSION_EXPIRED', 'This session has expired.');
  if (voucher.status !== 'REDEEMED' || purchase.status !== 'VERIFIED') throw new AppError('INVALID_STATE', 'This session has no verified, redeemed voucher.');
  const kind = sessionKind(session.planSnapshot);
  if (kind !== 'ATTENDANCE_DAYS' && (!session.expiresAt || session.startBusinessDate !== businessDate(now))) {
    throw new AppError('SESSION_EXPIRED', 'This plan cannot be used beyond its activation date.');
  }
  const { date, hours, isOpen } = openingStatus(now, config.schedule);
  if (!hours || !isOpen) throw new AppError('OUTSIDE_OPENING_HOURS', 'Check-in is available only during opening hours.');
  const [existing] = await tx.select().from(checkIns).where(and(eq(checkIns.usageSessionId, session.id), eq(checkIns.businessDate, date)));
  if (existing) {
    if (now >= existing.accessEndsAt) throw new AppError('SESSION_EXPIRED', "Today's access has ended.");
    return { created: false, checkIn: checkInView(existing), session: adminSessionView(session, customer, existing, now) };
  }
  let updated = session;
  if (kind === 'ATTENDANCE_DAYS') {
    if (session.daysUsed === null || session.daysUsed < 1 || session.daysUsed >= session.planSnapshot.durationValue) {
      throw new AppError('INVALID_STATE', 'The attendance balance is inconsistent. Contact support.');
    }
    const daysUsed = session.daysUsed + 1;
    const [saved] = await tx.update(usageSessions).set({ daysUsed,
      expiresAt: daysUsed === session.planSnapshot.durationValue ? hours.closesAt : session.expiresAt,
    }).where(eq(usageSessions.id, session.id)).returning();
    updated = saved!;
  }
  const end = updated.expiresAt && updated.expiresAt < hours.closesAt ? updated.expiresAt : hours.closesAt;
  const [arrival] = await tx.insert(checkIns).values({ usageSessionId: session.id, businessDate: date,
    checkedInAt: now, checkedInBy: actor.id, accessEndsAt: end, closingAt: hours.closesAt }).returning();
  await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: 'CHECK_IN_RECORDED',
    targetType: 'session', targetId: session.id, changes: { checkInId: arrival!.id, businessDate: date,
      daysUsed: { before: session.daysUsed, after: updated.daysUsed }, accessEndsAt: end.toISOString() } });
  await emitAdminEvent(tx, 'CHECK_IN_RECORDED', { usageSessionId: session.id, checkInId: arrival!.id, userId: customer.id, businessDate: date });
  return { created: true, checkIn: checkInView(arrival!), session: adminSessionView(updated, customer, arrival!, now) };
}

export async function checkInExistingSession(db: Db, actor: Actor, id: string, key: string) {
  const result = await runIdempotent(db, { actorId: actor.id, operation: 'checkInExistingSession', key, payload: { id } }, async (tx) => {
    const response = await attendLocked(tx, actor, await lockSessionGraph(tx, id));
    return { status: 200, body: response, resultReference: id };
  });
  return result.body;
}

/** Compatibility route uses saved bank evidence; pending purchases still need explicit review. */
export async function checkInVoucher(db: Db, actor: Actor, code: string, key: string, acknowledgedMinutes?: number) {
  try {
    const result = await runIdempotent(db, { actorId: actor.id, operation: 'checkInVoucher', key,
      payload: { code: normalizeVoucherCode(code), acknowledgedMinutes } }, async (tx) => {
      const graph = await lockVoucherGraph(tx, code);
      let response: z.output<typeof CheckInExistingResult>['session'];
      if (graph.voucher.status === 'UNUSED') {
        const { purchase } = graph;
        if (purchase.status !== 'VERIFIED' || !purchase.reviewedReceiptId || !purchase.verifiedPaymentReference
          || !purchase.verifiedPaymentDestinationId || !purchase.verifiedAmountKobo) {
          throw new AppError('INVALID_STATE', 'Verify the bank transfer before using this check-in route.');
        }
        response = (await activateLocked(tx, actor, graph, { reviewedReceiptId: purchase.reviewedReceiptId,
          verifiedPaymentReference: purchase.verifiedPaymentReference, verifiedPaymentDestinationId: purchase.verifiedPaymentDestinationId,
          verifiedAmountKobo: purchase.verifiedAmountKobo }, acknowledgedMinutes)).session;
      } else {
        if (graph.voucher.status === 'REVOKED') throw new AppError('VOUCHER_REVOKED', 'This voucher has been revoked.');
        const [session] = await tx.select().from(usageSessions).where(eq(usageSessions.voucherId, graph.voucher.id)).for('update');
        if (!session) throw new AppError('INVALID_STATE', 'This voucher has no session.');
        if (session.userId !== graph.customer.id || session.purchaseSessionId !== graph.purchase.id) {
          throw new AppError('INVALID_STATE', 'Session ownership is inconsistent.');
        }
        response = (await attendLocked(tx, actor, { ...graph, session })).session;
      }
      return { status: 200, body: { sessionId: response.id, daysUsed: response.progress.daysUsed, status: response.effectiveStatus }, resultReference: response.id };
    });
    return result.body;
  } catch (error) { rethrowActivationError(error); }
}

export async function terminateSession(db: Db, actor: Actor, id: string, key: string, reason: string) {
  const result = await runIdempotent(db, { actorId: actor.id, operation: 'terminateSession', key, payload: { id, reason } }, async (tx) => {
    const { session } = await lockSessionGraph(tx, id, false);
    const now = new Date();
    if (session.status === 'TERMINATED') return { status: 200, body: await getAdminSession(tx, id, now), resultReference: id };
    if (effectiveStatus(session, now) !== 'ACTIVE') throw new AppError('SESSION_EXPIRED', 'This session has already expired.');
    await tx.update(usageSessions).set({ status: 'TERMINATED', terminatedAt: now,
      terminatedBy: actor.id, terminationReason: reason }).where(eq(usageSessions.id, id));
    await recordAdminAction(tx, { adminId: actor.id, requestId: actor.requestId, action: 'SESSION_TERMINATED',
      targetType: 'session', targetId: id, reason, changes: { status: { before: session.status, after: 'TERMINATED' } } });
    await emitAdminEvent(tx, 'SESSION_TERMINATED', { usageSessionId: id, userId: session.userId });
    return { status: 200, body: await getAdminSession(tx, id, now), resultReference: id };
  });
  return result.body;
}
