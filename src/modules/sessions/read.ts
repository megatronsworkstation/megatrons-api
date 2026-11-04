import { and, desc, eq, gte, lt, or, ilike, sql } from 'drizzle-orm';
import { getDb, type Executor } from '../../db/client.js';
import { checkIns, purchaseSessions, usageSessions, users } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import {
  businessDate,
  businessDateRange,
  hourlyAccess,
  hoursFor,
  openingStatus,
} from '../../lib/time.js';
import { config } from '../../config/index.js';
import { keyset, toPage } from '../../lib/pagination.js';
import { findPurchase } from '../purchases/read.js';
import { adminPurchaseDetail } from '../purchases/writes.js';
import { CheckIn, UsageSession } from './schemas.js';

export const userRef = (u: typeof users.$inferSelect) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  phone: u.phone,
});
export function attendance(r: typeof checkIns.$inferSelect) {
  return CheckIn.parse({
    ...r,
    checkedInAt: r.checkedInAt.toISOString(),
    accessEndsAt: r.accessEndsAt.toISOString(),
    closingAt: r.closingAt.toISOString(),
  });
}
export function isSessionExpired(
  s: typeof usageSessions.$inferSelect,
  now = new Date(),
  todayCheckIn?: typeof checkIns.$inferSelect,
) {
  if (s.status === 'EXPIRED') return true;
  if (s.status === 'TERMINATED') return false;
  if (s.expiresAt && now >= s.expiresAt) return true;
  const p = s.planSnapshot;
  if (!p) return false;
  if (p.durationUnit === 'HOURS') {
    if (s.expiresAt && now >= s.expiresAt) return true;
    if (s.startedAt && now.getTime() >= s.startedAt.getTime() + p.durationValue * 3600_000) return true;
  }
  if (p.durationUnit === 'DAYS') {
    const daysUsed = s.daysUsed ?? 0;
    if (daysUsed >= p.durationValue) {
      if (!todayCheckIn || now >= todayCheckIn.accessEndsAt) {
        return true;
      }
    }
  }
  return false;
}

export async function sessionView(
  s: typeof usageSessions.$inferSelect,
  db: Executor = getDb(),
  now = new Date(),
) {
  const [today] = await db
    .select()
    .from(checkIns)
    .where(and(eq(checkIns.usageSessionId, s.id), eq(checkIns.businessDate, businessDate(now))));
  const p = s.planSnapshot;
  const deadline = today?.accessEndsAt ?? s.expiresAt;
  const closing = today?.closingAt ?? hoursFor(businessDate(now), config.schedule)?.closesAt;
  const expired = isSessionExpired(s, now, today);
  const effectiveStatus = s.status === 'TERMINATED' ? 'TERMINATED' : expired ? 'EXPIRED' : s.status;
  return UsageSession.parse({
    ...s,
    plan: p,
    planSnapshot: p,
    effectiveStatus,
    purchaseId: s.purchaseSessionId,
    startedAt: s.startedAt.toISOString(),
    expiresAt: s.expiresAt?.toISOString() ?? null,
    currentAccessEndsAt: deadline?.toISOString() ?? null,
    todayClosingAt: closing?.toISOString() ?? null,
    terminatedAt: s.terminatedAt?.toISOString() ?? null,
    progress: {
      // Multi-day passes count only the days the customer comes in, whatever older
      // plan snapshots stored as dayCountingMode.
      kind:
        p.durationUnit === 'HOURS'
          ? 'HOURLY'
          : p.durationValue === 1
            ? 'SINGLE_DAY'
            : 'ATTENDANCE_DAYS',
      daysUsed: s.daysUsed,
      daysTotal: p.durationUnit === 'DAYS' ? p.durationValue : null,
      daysRemaining:
        p.durationUnit === 'DAYS' ? Math.max(0, p.durationValue - (s.daysUsed ?? 0)) : null,
      remainingSeconds: deadline
        ? Math.max(0, Math.floor((deadline.getTime() - now.getTime()) / 1000))
        : null,
      attendingToday: !!today && now < today.accessEndsAt && effectiveStatus === 'ACTIVE',
      displayText:
        p.durationUnit === 'HOURS'
          ? 'Hourly session'
          : `Day ${s.daysUsed ?? 1} of ${p.durationValue}`,
    },
  });
}
export async function adminSession(id: string, db: Executor = getDb(), detail = false) {
  const [s] = await db.select().from(usageSessions).where(eq(usageSessions.id, id));
  if (!s) throw new AppError('NOT_FOUND', 'Session not found.');
  const [u] = await db.select().from(users).where(eq(users.id, s.userId));
  const [lastVisit] = await db
    .select({ name: users.name, email: users.email })
    .from(checkIns)
    .innerJoin(users, eq(users.id, checkIns.checkedInBy))
    .where(eq(checkIns.usageSessionId, s.id))
    .orderBy(desc(checkIns.checkedInAt))
    .limit(1);
  const [pRef] = await db
    .select({ paymentReference: purchaseSessions.paymentReference })
    .from(purchaseSessions)
    .where(eq(purchaseSessions.id, s.purchaseSessionId));
  const view = {
    ...(await sessionView(s, db)),
    customer: userRef(u!),
    // Staff member who recorded the latest visit.
    authorizedBy: lastVisit ? (lastVisit.name ?? lastVisit.email) : undefined,
    paymentReference: pRef?.paymentReference ?? undefined,
  };
  if (!detail) return view;
  const p = await findPurchase(s.purchaseSessionId, undefined, db);
  const [reviewer] = p.reviewedBy
    ? await db.select().from(users).where(eq(users.id, p.reviewedBy))
    : [];
  const [terminator] = s.terminatedBy
    ? await db.select().from(users).where(eq(users.id, s.terminatedBy))
    : [];
  const visits = await db
    .select()
    .from(checkIns)
    .where(eq(checkIns.usageSessionId, id))
    .orderBy(checkIns.checkedInAt);
  return {
    ...view,
    checkIns: visits.map(attendance),
    purchase: {
      id: p.id,
      paymentReference: p.paymentReference,
      verifiedPaymentReference: p.verifiedPaymentReference,
      verifiedAmountKobo: p.verifiedAmountKobo,
      reviewedBy: reviewer ? userRef(reviewer) : null,
      reviewedAt: p.reviewedAt?.toISOString() ?? null,
    },
    terminatedBy: terminator ? userRef(terminator) : null,
  };
}
export async function listSessions(query: any, mode: 'active' | 'past' | 'mine', userId?: string) {
  const now = new Date();
  const effective = sql`case when ${usageSessions.status} = 'ACTIVE' and ${usageSessions.expiresAt} <= ${now} then 'EXPIRED' else ${usageSessions.status}::text end`;
  const dates = businessDateRange(query.startedFrom, query.startedTo);
  const pg = keyset({
    sortColumn: usageSessions.startedAt,
    idColumn: usageSessions.id,
    dir: query.order,
    cursor: query.cursor,
    parse: (v) => {
      const d = new Date(String(v));
      if (!Number.isFinite(d.getTime())) throw new AppError('VALIDATION_ERROR', 'Invalid cursor.');
      return d;
    },
  });
  const rows = await getDb()
    .select({ s: usageSessions })
    .from(usageSessions)
    .innerJoin(users, eq(users.id, usageSessions.userId))
    .innerJoin(purchaseSessions, eq(purchaseSessions.id, usageSessions.purchaseSessionId))
    .where(
      and(
        pg.where,
        userId || query.userId ? eq(usageSessions.userId, userId ?? query.userId) : undefined,
        // 'past' is the staff history list: every session unless `status` narrows it.
        mode === 'active' ? eq(effective, 'ACTIVE') : undefined,
        query.status ? eq(effective, query.status) : undefined,
        query.planId ? eq(purchaseSessions.planId, query.planId) : undefined,
        query.search
          ? or(ilike(users.name, `%${query.search}%`), ilike(users.email, `%${query.search}%`))
          : undefined,
        dates.gte ? gte(usageSessions.startedAt, dates.gte) : undefined,
        dates.lt ? lt(usageSessions.startedAt, dates.lt) : undefined,
      ),
    )
    .orderBy(...pg.orderBy)
    .limit(query.limit + 1);
  const page = toPage(
    rows.map((r) => r.s),
    query.limit,
    (s) => s.startedAt,
  );
  return {
    items: await Promise.all(
      page.items.map((s) => (mode === 'mine' ? sessionView(s) : adminSession(s.id))),
    ),
    nextCursor: page.nextCursor,
  };
}
export async function todayCheckIns(query: any) {
  const pg = keyset({
    sortColumn: checkIns.checkedInAt,
    idColumn: checkIns.id,
    dir: query.order,
    cursor: query.cursor,
    parse: (v) => {
      const d = new Date(String(v));
      if (!Number.isFinite(d.getTime())) throw new AppError('VALIDATION_ERROR', 'Invalid cursor.');
      return d;
    },
  });
  const rows = await getDb()
    .select({ c: checkIns, s: usageSessions, u: users, p: purchaseSessions })
    .from(checkIns)
    .innerJoin(usageSessions, eq(usageSessions.id, checkIns.usageSessionId))
    .innerJoin(users, eq(users.id, usageSessions.userId))
    .innerJoin(purchaseSessions, eq(purchaseSessions.id, usageSessions.purchaseSessionId))
    .where(
      and(
        eq(checkIns.businessDate, query.date ?? businessDate(new Date())),
        pg.where,
        query.userId ? eq(users.id, query.userId) : undefined,
        query.planId ? eq(purchaseSessions.planId, query.planId) : undefined,
      ),
    )
    .orderBy(...pg.orderBy)
    .limit(query.limit + 1);
  const page = toPage(
    rows.map((r) => ({ ...r, id: r.c.id })),
    query.limit,
    (r) => r.c.checkedInAt,
  );
  return {
    items: await Promise.all(
      page.items.map(async (r) => {
        const [by] = await getDb().select().from(users).where(eq(users.id, r.c.checkedInBy));
        return {
          ...attendance(r.c),
          customer: userRef(r.u),
          plan: r.s.planSnapshot,
          paymentReference: r.p.paymentReference,
          sessionStatus: (await sessionView(r.s)).effectiveStatus,
          checkedInBy: userRef(by!),
        };
      }),
    ),
    nextCursor: page.nextCursor,
  };
}
export async function checkInDetails(purchaseId: string) {
  const db = getDb();
  const p = await findPurchase(purchaseId);
  const detail = await adminPurchaseDetail(db, p);
  const [u] = await db.select().from(users).where(eq(users.id, p.userId));
  const [active] = await db
    .select()
    .from(usageSessions)
    .where(
      and(
        eq(usageSessions.userId, p.userId),
        eq(usageSessions.status, 'ACTIVE'),
        or(
          sql`${usageSessions.expiresAt} is null`,
          sql`${usageSessions.expiresAt} > ${new Date()}`,
        ),
      ),
    );
  const now = new Date(),
    opening = openingStatus(now, config.schedule);
  const blockers: Array<{ code: any; message: string }> = [];
  if (u!.status !== 'ACTIVE')
    blockers.push({ code: 'ACCOUNT_INACTIVE', message: 'Customer account is inactive.' });
  if (!['PENDING_VERIFICATION', 'VERIFIED'].includes(p.status))
    blockers.push({ code: 'INVALID_STATE', message: 'Purchase is not ready for review.' });
  if (p.status !== 'VERIFIED' && !p.latestReceiptId)
    blockers.push({ code: 'INVALID_STATE', message: 'A receipt is required.' });
  if (!opening.isOpen)
    blockers.push({ code: 'OUTSIDE_OPENING_HOURS', message: 'The business is closed.' });
  if (active && active.purchaseSessionId !== p.id)
    blockers.push({ code: 'USER_HAS_ACTIVE_SESSION', message: 'Customer has an active session.' });
  const [prior] = await db
    .select()
    .from(usageSessions)
    .where(eq(usageSessions.purchaseSessionId, p.id));
  if (prior?.status === 'TERMINATED')
    blockers.push({ code: 'SESSION_TERMINATED', message: 'Session was terminated.' });
  if (prior && (prior.status === 'EXPIRED' || (prior.expiresAt && prior.expiresAt <= now)))
    blockers.push({ code: 'SESSION_EXPIRED', message: 'Session has expired.' });
  const plan = p.planSnapshot;
  const hours = opening.hours;
  const hourly =
    hours && plan.durationUnit === 'HOURS'
      ? hourlyAccess(now, plan.durationValue, hours.closesAt)
      : null;
  return {
    serverNow: now.toISOString(),
    customer: { ...userRef(u!), status: u!.status },
    purchase: { ...detail },
    latestReceipt: detail.latestReceipt,
    activeSession: active ? await adminSession(active.id) : null,
    proposedAccess:
      hours && opening.isOpen
        ? {
            kind:
              plan.durationUnit === 'HOURS'
                ? 'HOURLY'
                : plan.durationValue === 1
                  ? 'SINGLE_DAY'
                  : 'ATTENDANCE_DAYS',
            startsAt: now.toISOString(),
            closesAt: hours.closesAt.toISOString(),
            expiresAt:
              hourly?.expiresAt.toISOString() ??
              (plan.durationValue === 1 ? hours.closesAt.toISOString() : null),
            requestedMinutes: hourly ? plan.durationValue * 60 : null,
            grantedMinutes: hourly?.grantedMinutes ?? null,
            shortened: hourly?.shortened ?? false,
            daysTotal: plan.durationUnit === 'DAYS' ? plan.durationValue : null,
          }
        : null,
    eligibility: { canActivate: blockers.length === 0, blockers },
    paymentDestinations: config.paymentDestinations.filter((d) => d.active),
  };
}

export async function myActiveSession(userId: string) {
  const db = getDb();
  const now = new Date();
  const bDate = businessDate(now);
  const activeSessions = await db
    .select()
    .from(usageSessions)
    .where(and(eq(usageSessions.userId, userId), eq(usageSessions.status, 'ACTIVE')))
    .orderBy(desc(usageSessions.startedAt));

  let activeSession: typeof usageSessions.$inferSelect | null = null;
  let activeVisit: typeof checkIns.$inferSelect | null = null;

  for (const s of activeSessions) {
    const [visit] = await db
      .select()
      .from(checkIns)
      .where(and(eq(checkIns.usageSessionId, s.id), eq(checkIns.businessDate, bDate)));

    if (isSessionExpired(s, now, visit)) {
      await db
        .update(usageSessions)
        .set({ status: 'EXPIRED' })
        .where(eq(usageSessions.id, s.id));
    } else if (!activeSession) {
      activeSession = s;
      activeVisit = visit ?? null;
    }
  }

  return {
    serverNow: now.toISOString(),
    session: activeSession ? await sessionView(activeSession, db, now) : null,
    todayCheckIn: activeVisit ? attendance(activeVisit) : null,
    unusedVoucherCount: 0,
  };
}
