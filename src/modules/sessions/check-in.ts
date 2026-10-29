import { enqueue } from '../notifications/service.js';
import { sql } from 'drizzle-orm';
import { ordersPaidWith } from '../purchases/payment-reuse.js';
import { findPurchase } from '../purchases/read.js';
import { recordReceiptReview } from '../purchases/writes.js';
import { adminSession, attendance } from './read.js';
import { recordAdminAction } from '../../lib/audit.js';
import { and, eq } from 'drizzle-orm';
import { config } from '../../config/index.js';
import { getDb, type Tx } from '../../db/client.js';
import { checkIns, purchaseSessions, usageSessions, users } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { hourlyAccess, openingStatus } from '../../lib/time.js';
import { runIdempotent } from '../../lib/idempotency.js';
import type { HandlerContext } from '../../http/route.js';
import { emitAdminEvent, emitCustomerEvent } from '../../lib/events.js';

/**
 * Minutes left until closing shrink while staff confirm with the customer. An acknowledgement
 * covers the granted time if it is that or up to this much more: the customer agreed to the
 * larger number shown a moment earlier.
 */
export const SHORTENED_ACK_TOLERANCE_MINUTES = 5;

export function acknowledgesShortening(acknowledged: number | undefined, granted: number) {
  return (
    acknowledged !== undefined &&
    acknowledged >= granted &&
    acknowledged <= granted + SHORTENED_ACK_TOLERANCE_MINUTES
  );
}

/** The customer lock serializes every activation for that customer, across purchases. */
export async function checkInPurchase(
  purchaseId: string,
  adminId: string,
  acknowledgedMinutes?: number,
  transaction?: Tx,
) {
  const activate = async (tx: Tx) => {
    const [p] = await tx.select().from(purchaseSessions).where(eq(purchaseSessions.id, purchaseId));
    if (!p) throw new AppError('NOT_FOUND', 'Purchase not found.');
    const [customer] = await tx.select().from(users).where(eq(users.id, p.userId)).for('update');
    if (customer?.status !== 'ACTIVE')
      throw new AppError('ACCOUNT_INACTIVE', 'Customer account is inactive.');
    if (p.status !== 'VERIFIED') throw new AppError('INVALID_STATE', 'Payment is not verified.');
    const now = new Date();
    const { date, hours, isOpen } = openingStatus(now, config.schedule);
    const [existing] = await tx
      .select()
      .from(usageSessions)
      .where(eq(usageSessions.purchaseSessionId, p.id));
    const [today] = existing
      ? await tx
          .select()
          .from(checkIns)
          .where(and(eq(checkIns.usageSessionId, existing.id), eq(checkIns.businessDate, date)))
      : [];
    if (
      existing &&
      today &&
      existing.status === 'ACTIVE' &&
      (!existing.expiresAt || now < existing.expiresAt)
    ) {
      return { success: true, session: existing };
    }
    if (!isOpen || !hours) throw new AppError('OUTSIDE_OPENING_HOURS', 'The business is closed.');
    if (existing?.status === 'TERMINATED')
      throw new AppError('SESSION_TERMINATED', 'Session was terminated.');
    if (
      existing &&
      (existing.status === 'EXPIRED' || (existing.expiresAt && now >= existing.expiresAt))
    ) {
      throw new AppError('SESSION_EXPIRED', 'Session has expired.');
    }
    if (existing) {
      const plan = existing.planSnapshot;
      // Every multi-day pass counts visits, including old snapshots saved as CONSECUTIVE_DAYS.
      if (plan.durationUnit !== 'DAYS' || (existing.daysUsed ?? 0) >= plan.durationValue) {
        throw new AppError('SESSION_EXPIRED', 'No attendance days remain.');
      }
      const daysUsed = (existing.daysUsed ?? 0) + 1;
      const [session] = await tx
        .update(usageSessions)
        .set({ daysUsed, expiresAt: daysUsed === plan.durationValue ? hours.closesAt : null })
        .where(eq(usageSessions.id, existing.id))
        .returning();
      await tx.insert(checkIns).values({
        usageSessionId: existing.id,
        businessDate: date,
        checkedInAt: now,
        checkedInBy: adminId,
        accessEndsAt: hours.closesAt,
        closingAt: hours.closesAt,
      });
      await emitAdminEvent(tx, 'CHECK_IN_RECORDED', {
        usageSessionId: existing.id,
        userId: p.userId,
      });
      await emitCustomerEvent(tx, {
        userId: p.userId,
        type: 'CHECK_IN_RECORDED',
        payload: {
          sessionId: existing.id,
          purchaseId: p.id,
          daysUsed,
          daysTotal: plan.durationValue,
          planTitle: plan.title,
        },
      });
      return { success: true, session: session! };
    }
    const actives = await tx
      .select()
      .from(usageSessions)
      .where(and(eq(usageSessions.userId, p.userId), eq(usageSessions.status, 'ACTIVE')))
      .for('update');
    for (const active of actives) {
      if (active.expiresAt && now >= active.expiresAt) {
        await tx
          .update(usageSessions)
          .set({ status: 'EXPIRED' })
          .where(eq(usageSessions.id, active.id));
      } else
        throw new AppError('USER_HAS_ACTIVE_SESSION', 'Customer already has an active session.');
    }
    const plan = p.planSnapshot;
    let expiresAt: Date | null = null;
    let shortenedFromMinutes: number | null = null;
    if (plan.durationUnit === 'HOURS') {
      const access = hourlyAccess(now, plan.durationValue, hours.closesAt);
      if (
        access.shortened &&
        (config.lateHourlyPolicy !== 'ALLOW_SHORTENED_WITH_ACK' ||
          !acknowledgesShortening(acknowledgedMinutes, access.grantedMinutes))
      ) {
        throw new AppError(
          'INSUFFICIENT_TIME_BEFORE_CLOSING',
          'Acknowledge the shortened access time.',
          undefined,
          { grantedMinutes: access.grantedMinutes },
        );
      }
      expiresAt = access.expiresAt;
      shortenedFromMinutes = access.shortened ? plan.durationValue * 60 : null;
    } else if (plan.durationValue === 1) expiresAt = hours.closesAt;
    const [session] = await tx
      .insert(usageSessions)
      .values({
        userId: p.userId,
        purchaseSessionId: p.id,
        planSnapshot: plan,
        startedAt: now,
        startBusinessDate: date,
        expiresAt,
        daysUsed: plan.durationUnit === 'DAYS' ? 1 : null,
        shortenedFromMinutes,
      })
      .returning();
    await tx.insert(checkIns).values({
      usageSessionId: session!.id,
      businessDate: date,
      checkedInAt: now,
      checkedInBy: adminId,
      accessEndsAt: expiresAt ?? hours.closesAt,
      closingAt: hours.closesAt,
    });
    await enqueue(
      tx,
      'SESSION_ACTIVATED',
      p.userId,
      customer!.email,
      `session-activated:${session!.id}`,
    );
    await recordAdminAction(tx, {
      adminId,
      action: 'SESSION_STARTED',
      targetType: 'session',
      targetId: session!.id,
    });
    await emitAdminEvent(tx, 'SESSION_STARTED', { usageSessionId: session!.id, userId: p.userId });
    await emitAdminEvent(tx, 'CHECK_IN_RECORDED', {
      usageSessionId: session!.id,
      userId: p.userId,
    });
    await emitCustomerEvent(tx, {
      userId: p.userId,
      type: 'SESSION_STARTED',
      payload: {
        sessionId: session!.id,
        purchaseId: p.id,
        status: 'ACTIVE',
        startedAt: now.toISOString(),
        expiresAt: expiresAt?.toISOString() ?? null,
        planTitle: plan.title,
      },
    });
    return { success: true, session: session! };
  };
  return transaction ? activate(transaction) : getDb().transaction(activate);
}

export async function terminateSession(
  ctx: HandlerContext<{ id: string }, undefined, { reason?: string }>,
) {
  return (
    await runIdempotent(
      getDb(),
      {
        actorId: ctx.auth!.user.id,
        operation: 'terminateSession',
        key: ctx.idempotencyKey!,
        payload: { id: ctx.params.id, ...ctx.body },
      },
      async (tx) => {
        const [session] = await tx
          .select()
          .from(usageSessions)
          .where(eq(usageSessions.id, ctx.params.id));
        if (!session) throw new AppError('NOT_FOUND', 'Session not found.');
        await tx.select().from(users).where(eq(users.id, session.userId)).for('update');
        const [current] = await tx
          .select()
          .from(usageSessions)
          .where(eq(usageSessions.id, session.id))
          .for('update');
        if (current!.status !== 'ACTIVE')
          throw new AppError('INVALID_STATE', 'Session is not active.');
        const reason = ctx.body.reason ?? 'Checked out by front desk';
        await tx
          .update(usageSessions)
          .set({
            status: 'TERMINATED',
            terminatedAt: new Date(),
            terminatedBy: ctx.auth!.user.id,
            terminationReason: reason,
          })
          .where(eq(usageSessions.id, session.id));
        await emitAdminEvent(tx, 'SESSION_TERMINATED', {
          usageSessionId: session.id,
          userId: session.userId,
        });
        await emitCustomerEvent(tx, {
          userId: session.userId,
          type: 'SESSION_TERMINATED',
          payload: { sessionId: session.id, status: 'TERMINATED', reason },
        });
        return { status: 200, body: { success: true } };
      },
    )
  ).body;
}

export async function confirmCheckIn(ctx: HandlerContext<any, any, any>) {
  const body = ctx.body;
  return (
    await runIdempotent(
      getDb(),
      {
        actorId: ctx.auth!.user.id,
        operation: 'confirmAndCheckIn',
        key: ctx.idempotencyKey!,
        payload: body,
      },
      async (tx) => {
        const p = await findPurchase(body.purchaseId, undefined, tx);
        await tx.select().from(users).where(eq(users.id, p.userId)).for('update');
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${p.userId + p.paymentReference},0))`,
        );
        const order = await tx
          .select()
          .from(purchaseSessions)
          .where(
            and(
              eq(purchaseSessions.userId, p.userId),
              eq(purchaseSessions.paymentReference, p.paymentReference),
            ),
          )
          .orderBy(purchaseSessions.id)
          .for('update');
        const current = order.find((r) => r.id === p.id)!;
        const [existing] = await tx
          .select()
          .from(usageSessions)
          .where(eq(usageSessions.purchaseSessionId, p.id));
        if (!existing) {
          if (order.some((r) => !['PENDING_VERIFICATION', 'VERIFIED'].includes(r.status)))
            throw new AppError('INVALID_STATE', 'Purchase cannot be activated.');
          if (current.status !== 'VERIFIED') {
            if (current.latestReceiptId && current.latestReceiptId !== body.reviewedReceiptId)
              throw new AppError('RECEIPT_CHANGED', 'Receipt changed since review.');
            const destination = body.paymentDestinationId
              ? config.paymentDestinations.find((d) => d.id === body.paymentDestinationId && d.active)
              : config.paymentDestinations.find((d) => d.active);
            const amount = order.reduce((sum, r) => sum + r.expectedAmountKobo, 0);
            if (body.receivedAmountKobo !== undefined && amount !== body.receivedAmountKobo)
              throw new AppError(
                'PAYMENT_AMOUNT_MISMATCH',
                'Received amount must match the entire order.',
              );
            const verifiedRef = body.verifiedPaymentReference ?? `MANUAL-${p.paymentReference}`;
            if (destination) {
              await tx.execute(
                sql`select pg_advisory_xact_lock(hashtextextended(${'payment:' + destination.id + ':' + verifiedRef},0))`,
              );
              const used = await ordersPaidWith(
                tx,
                [destination.id],
                verifiedRef,
              );
              if (used.some((r) => r.userId !== p.userId || r.paymentReference !== p.paymentReference))
                throw new AppError(
                  'PAYMENT_ALREADY_USED',
                  'Bank payment already verified for another order.',
                );
            }
            await tx
              .update(purchaseSessions)
              .set({
                status: 'VERIFIED',
                reviewedReceiptId: current.latestReceiptId ?? null,
                reviewedBy: ctx.auth!.user.id,
                reviewedAt: new Date(),
                verifiedPaymentReference: verifiedRef,
                verifiedPaymentDestinationId: destination?.id ?? null,
              })
              .where(
                and(
                  eq(purchaseSessions.userId, p.userId),
                  eq(purchaseSessions.paymentReference, p.paymentReference),
                ),
              );
            for (const item of order)
              await tx
                .update(purchaseSessions)
                .set({ verifiedAmountKobo: item.expectedAmountKobo })
                .where(eq(purchaseSessions.id, item.id));
            if (current.latestReceiptId) {
              await recordReceiptReview(tx, current.latestReceiptId, {
                outcome: 'VERIFIED',
                reason: null,
                by: ctx.auth!.user.id,
                at: new Date(),
              });
            }
          }
          await tx
            .update(users)
            .set({ lastVerifiedPurchaseAt: new Date() })
            .where(eq(users.id, p.userId));
          await recordAdminAction(tx, {
            adminId: ctx.auth!.user.id,
            requestId: ctx.requestId,
            action: 'PURCHASE_VERIFIED',
            targetType: 'purchase',
            targetId: p.id,
          });
          await emitAdminEvent(tx, 'PURCHASE_VERIFIED', {
            purchaseId: p.id,
            userId: p.userId,
            paymentReference: p.paymentReference,
            status: 'VERIFIED',
          });
          await emitCustomerEvent(tx, {
            userId: p.userId,
            type: 'PURCHASE_VERIFIED',
            payload: {
              purchaseId: p.id,
              paymentReference: p.paymentReference,
              status: 'VERIFIED',
              planTitle: p.planSnapshot.title,
            },
          });
        }
        const result = await checkInPurchase(
          p.id,
          ctx.auth!.user.id,
          body.acknowledgedShortenedMinutes,
          tx,
        );
        const [visit] = await tx
          .select()
          .from(checkIns)
          .where(
            and(
              eq(checkIns.usageSessionId, result.session.id),
              eq(checkIns.businessDate, openingStatus(new Date(), config.schedule).date),
            ),
          );
        return {
          status: 201,
          body: {
            alreadyActivated: !!existing,
            session: await adminSession(result.session.id, tx),
            checkIn: attendance(visit!),
          },
        };
      },
    )
  ).body;
}

export async function checkInExisting(ctx: HandlerContext<any, any, any>) {
  return (
    await runIdempotent(
      getDb(),
      {
        actorId: ctx.auth!.user.id,
        operation: 'checkInExistingSession',
        key: ctx.idempotencyKey!,
        payload: { id: ctx.params.id },
      },
      async (tx) => {
        const [s] = await tx
          .select()
          .from(usageSessions)
          .where(eq(usageSessions.id, ctx.params.id));
        if (!s) throw new AppError('NOT_FOUND', 'Session not found.');
        await tx.select().from(users).where(eq(users.id, s.userId)).for('update');
        const date = openingStatus(new Date(), config.schedule).date;
        const [before] = await tx
          .select()
          .from(checkIns)
          .where(and(eq(checkIns.usageSessionId, s.id), eq(checkIns.businessDate, date)));
        await checkInPurchase(s.purchaseSessionId, ctx.auth!.user.id, undefined, tx);
        const [visit] = await tx
          .select()
          .from(checkIns)
          .where(and(eq(checkIns.usageSessionId, s.id), eq(checkIns.businessDate, date)));
        return {
          status: 200,
          body: {
            created: !before,
            session: await adminSession(s.id, tx),
            checkIn: attendance(visit!),
          },
        };
      },
    )
  ).body;
}
