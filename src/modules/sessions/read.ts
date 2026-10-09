import { and, asc, eq, gte, lt, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../../config/index.js';
import type { Executor } from '../../db/client.js';
import { checkIns, purchaseSessions, usageSessions, users, vouchers } from '../../db/schema/index.js';
import { voucherCodeHash } from '../../lib/crypto.js';
import { AppError, notFound, type ErrorCode } from '../../lib/errors.js';
import { businessDate, businessDateRange } from '../../lib/time.js';
import { timestampPage, timestampValue } from '../../lib/timestamp-page.js';
import { getAdminPurchase, voucherSummary } from '../purchases/read.js';
import { adminSessionView, checkInView, effectiveStatus, proposedAccess, sessionView, userRef } from './model.js';
import type { AdminSessionDetail, CheckInDetails, CheckInLookupParams, ListMySessionsQuery } from './schemas.js';

export async function getActiveSession(db: Executor, userId: string, now = new Date()) {
  const [row] = await db.select({ session: usageSessions, today: checkIns }).from(usageSessions)
    .leftJoin(checkIns, and(eq(checkIns.usageSessionId, usageSessions.id), eq(checkIns.businessDate, businessDate(now))))
    .where(and(eq(usageSessions.userId, userId), eq(usageSessions.status, 'ACTIVE')));
  const [count] = await db.select({ value: sql<number>`count(*)::int` }).from(vouchers)
    .where(and(eq(vouchers.userId, userId), eq(vouchers.status, 'UNUSED')));
  const active = row && effectiveStatus(row.session, now) === 'ACTIVE' ? row : null;
  return { serverNow: now.toISOString(), session: active ? sessionView(active.session, active.today, now) : null,
    todayCheckIn: active?.today ? checkInView(active.today) : null, unusedVoucherCount: count!.value };
}

export async function listMySessions(db: Executor, userId: string, query: z.output<typeof ListMySessionsQuery>, now = new Date()) {
  const paging = timestampPage({ column: usageSessions.startedAt, idColumn: usageSessions.id,
    order: query.order, cursor: query.cursor, scope: { operation: 'getPastSessions', userId,
      status: query.status ?? null, from: query.startedFrom ?? null, to: query.startedTo ?? null, order: query.order } });
  const dates = businessDateRange(query.startedFrom, query.startedTo);
  const status = query.status === 'EXPIRED'
    ? or(eq(usageSessions.status, 'EXPIRED'), and(eq(usageSessions.status, 'ACTIVE'), lte(usageSessions.expiresAt, now)))
    : query.status ? eq(usageSessions.status, query.status) : undefined;
  const rows = await db.select({ session: usageSessions, today: checkIns, sortValue: timestampValue(usageSessions.startedAt) })
    .from(usageSessions).leftJoin(checkIns,
      and(eq(checkIns.usageSessionId, usageSessions.id), eq(checkIns.businessDate, businessDate(now))))
    .where(and(eq(usageSessions.userId, userId), status, paging.where,
      dates.gte ? gte(usageSessions.startedAt, dates.gte) : undefined,
      dates.lt ? lt(usageSessions.startedAt, dates.lt) : undefined))
    .orderBy(...paging.orderBy).limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return { items: items.map((row) => sessionView(row.session, row.today, now)),
    nextCursor: rows.length > query.limit && last ? paging.cursor(last.session.id, last.sortValue) : null };
}

export async function getAdminSession(db: Executor, id: string, now = new Date()): Promise<z.output<typeof AdminSessionDetail>> {
  const [row] = await db.select({ session: usageSessions, customer: users, purchase: purchaseSessions, voucher: vouchers })
    .from(usageSessions).innerJoin(users, eq(users.id, usageSessions.userId))
    .innerJoin(purchaseSessions, eq(purchaseSessions.id, usageSessions.purchaseSessionId))
    .innerJoin(vouchers, eq(vouchers.id, usageSessions.voucherId)).where(eq(usageSessions.id, id));
  if (!row) throw notFound('Session');
  const arrivals = await db.select().from(checkIns).where(eq(checkIns.usageSessionId, id)).orderBy(asc(checkIns.businessDate));
  const [reviewer] = row.purchase.reviewedBy ? await db.select().from(users).where(eq(users.id, row.purchase.reviewedBy)) : [];
  const [terminator] = row.session.terminatedBy ? await db.select().from(users).where(eq(users.id, row.session.terminatedBy)) : [];
  return {
    ...adminSessionView(row.session, row.customer, arrivals.find((arrival) => arrival.businessDate === businessDate(now)) ?? null, now),
    checkIns: arrivals.map(checkInView), voucher: voucherSummary(row.voucher), terminatedBy: terminator ? userRef(terminator) : null,
    purchase: { id: row.purchase.id, paymentReference: row.purchase.paymentReference,
      verifiedPaymentReference: row.purchase.verifiedPaymentReference, verifiedAmountKobo: row.purchase.verifiedAmountKobo,
      reviewedBy: reviewer ? userRef(reviewer) : null, reviewedAt: row.purchase.reviewedAt?.toISOString() ?? null },
  };
}

export async function getCheckInDetails(db: Executor, input: z.output<typeof CheckInLookupParams>['voucherIdOrCode'], now = new Date()): Promise<z.output<typeof CheckInDetails>> {
  const lookup = z.uuid().safeParse(input).success ? eq(vouchers.id, input) : eq(vouchers.codeHash, voucherCodeHash(input));
  const [row] = await db.select({ voucher: vouchers, customer: users }).from(vouchers)
    .innerJoin(users, eq(users.id, vouchers.userId)).where(lookup);
  if (!row) throw notFound('Voucher');
  const purchase = await getAdminPurchase(db, row.voucher.purchaseSessionId);
  if (purchase.customer.id !== row.customer.id) throw new AppError('INVALID_STATE', 'Voucher ownership is inconsistent.');
  const [active] = await db.select().from(usageSessions).where(and(eq(usageSessions.userId, row.customer.id), eq(usageSessions.status, 'ACTIVE')));
  const [redeemed] = row.voucher.status === 'REDEEMED' ? await db.select().from(usageSessions)
    .where(eq(usageSessions.voucherId, row.voucher.id)) : [];
  const session = redeemed ?? (active && effectiveStatus(active, now) === 'ACTIVE' ? active : null);
  const sessionDetail = session ? await getAdminSession(db, session.id, now) : null;
  const blockers: z.output<typeof CheckInDetails>['eligibility']['blockers'] = [];
  const block = (code: ErrorCode, message: string) => { blockers.push({ code, message }); };
  if (row.customer.status !== 'ACTIVE') block('ACCOUNT_INACTIVE', 'This customer account is suspended or deactivated.');
  if (row.voucher.status === 'REVOKED') block('VOUCHER_REVOKED', 'This voucher has been revoked.');
  if (row.voucher.status === 'REDEEMED') block('VOUCHER_REDEEMED', 'This voucher has already been activated. Use its existing session for attendance.');
  if (!['PENDING_VERIFICATION', 'VERIFIED'].includes(purchase.status) || !purchase.latestReceipt) {
    block('INVALID_STATE', 'The purchase is not ready for activation.');
  }
  if (purchase.status === 'VERIFIED' && (!purchase.review.verifiedPaymentReference
    || !purchase.review.verifiedPaymentDestinationId || purchase.review.verifiedAmountKobo !== purchase.expectedAmountKobo
    || purchase.review.reviewedReceiptId !== purchase.latestReceipt?.id)) {
    block('INVALID_STATE', 'The saved bank review is incomplete or refers to an older receipt.');
  }
  if (active && effectiveStatus(active, now) === 'ACTIVE' && active.voucherId !== row.voucher.id) {
    block('USER_HAS_ACTIVE_SESSION', 'This customer already has a session with remaining validity.');
  }
  let access: z.output<typeof CheckInDetails>['proposedAccess'] = null;
  if (row.voucher.status === 'UNUSED' && ['PENDING_VERIFICATION', 'VERIFIED'].includes(purchase.status)) {
    try { access = proposedAccess(purchase.plan, now); }
    catch (error) {
      if (!(error instanceof AppError)) throw error;
      block(error.code, error.message);
    }
  }
  const destinations = config.paymentDestinations.filter((destination) => destination.active).map((destination) => ({
    id: destination.id, bankName: destination.bankName, accountName: destination.accountName, accountNumber: destination.accountNumber,
  }));
  const saved = purchase.paymentInstructions;
  if (!destinations.some((destination) => destination.id === saved.destinationId)) destinations.push({
    id: saved.destinationId, bankName: saved.bankName, accountName: saved.accountName, accountNumber: saved.accountNumber,
  });
  const reviewed = config.paymentDestinations.find((destination) => destination.id === purchase.review.verifiedPaymentDestinationId);
  if (reviewed && !destinations.some((destination) => destination.id === reviewed.id)) destinations.push({
    id: reviewed.id, bankName: reviewed.bankName, accountName: reviewed.accountName, accountNumber: reviewed.accountNumber,
  });
  return { serverNow: now.toISOString(), customer: { ...userRef(row.customer), status: row.customer.status },
    voucher: voucherSummary(row.voucher), purchase, latestReceipt: purchase.latestReceipt,
    activeSession: sessionDetail, proposedAccess: access, eligibility: { canActivate: blockers.length === 0, blockers },
    paymentDestinations: destinations };
}
