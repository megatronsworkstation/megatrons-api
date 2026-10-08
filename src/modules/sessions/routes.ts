import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
import {
  ActiveSessionResponse,
  AdminListActiveSessionsQuery,
  AdminListPastSessionsQuery,
  AdminSession,
  AdminSessionDetail,
  CheckInDetails,
  CheckInExistingResult,
  CheckInLookupParams,
  ConfirmAndCheckInBody,
  ConfirmAndCheckInResult,
  ListMySessionsQuery,
  TerminateSessionBody,
  TodayCheckIn,
  TodayCheckInsQuery,
  UsageSession,
} from './schemas.js';

export function registerSessionRoutes(api: ApiRouter) {
  const tags = ['Sessions'];

  api.route({
    method: 'get',
    path: '/me/sessions/active',
    operationId: 'getActiveSession',
    summary: "My current plan, progress, today's attendance and deadlines",
    description:
      '`session` is null when there is no active plan. Use `serverNow` to drive local countdowns (§4.6).',
    tags,
    auth: 'user',
    response: { status: 200, description: 'Active session', schema: ActiveSessionResponse },
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { usageSessions, checkIns } = await import('../../db/schema/sessions.js');
      const { vouchers } = await import('../../db/schema/purchases.js');
      const { eq, and, isNull, sql } = await import('drizzle-orm');
      
      const serverNow = new Date();
      const businessDate = serverNow.toISOString().split('T')[0] as string;
      
      // Get active session
      const [session] = await db
        .select()
        .from(usageSessions)
        .where(and(eq(usageSessions.userId, ctx.auth!.user.id), eq(usageSessions.status, 'ACTIVE')));
      
      let todayCheckIn = null;
      if (session) {
        const [checkIn] = await db
          .select()
          .from(checkIns)
          .where(and(eq(checkIns.usageSessionId, session.id), eq(checkIns.businessDate, businessDate)));
        todayCheckIn = checkIn || null;
      }

      // Count unused vouchers
      const [voucherCountRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(vouchers)
        .where(and(eq(vouchers.userId, ctx.auth!.user.id), eq(vouchers.status, 'UNUSED')));

      let mappedSession = null;
      if (session) {
        const plan = session.planSnapshot as any;
        const now = serverNow.getTime();
        const expiresAtMs = session.expiresAt ? session.expiresAt.getTime() : null;
        let effectiveStatus = session.status;
        if (effectiveStatus === 'ACTIVE' && expiresAtMs && now > expiresAtMs) {
          effectiveStatus = 'EXPIRED';
        }
        
        const attendingToday = !!todayCheckIn;
        
        const progress = {
          kind: plan.durationUnit === 'HOURS' ? 'HOURLY' : plan.dayCountingMode || 'SINGLE_DAY',
          daysUsed: session.daysUsed,
          daysTotal: plan.durationUnit === 'DAYS' ? plan.durationValue : null,
          daysRemaining: plan.durationUnit === 'DAYS' ? Math.max(0, plan.durationValue - (session.daysUsed || 0)) : null,
          remainingSeconds: expiresAtMs ? Math.max(0, Math.floor((expiresAtMs - now) / 1000)) : null,
          attendingToday,
          displayText: plan.durationUnit === 'HOURS' ? 'Hourly session' : `Day ${session.daysUsed || 1} of ${plan.durationValue}`,
        };

        mappedSession = {
          id: session.id,
          status: session.status,
          effectiveStatus,
          plan,
          voucherId: session.voucherId,
          purchaseId: session.purchaseSessionId,
          startedAt: session.startedAt.toISOString(),
          startBusinessDate: session.startBusinessDate,
          expiresAt: session.expiresAt?.toISOString() ?? null,
          currentAccessEndsAt: todayCheckIn?.accessEndsAt?.toISOString() ?? session.expiresAt?.toISOString() ?? null,
          shortenedFromMinutes: session.shortenedFromMinutes ?? null,
          terminatedAt: session.terminatedAt?.toISOString() ?? null,
          terminationReason: session.terminationReason ?? null,
          progress,
        };
      }

      return {
        serverNow: serverNow.toISOString(),
        session: mappedSession,
        todayCheckIn: todayCheckIn ? {
          id: todayCheckIn.id,
          usageSessionId: todayCheckIn.usageSessionId,
          businessDate: todayCheckIn.businessDate,
          checkedInAt: todayCheckIn.checkedInAt.toISOString(),
          accessEndsAt: todayCheckIn.accessEndsAt.toISOString(),
          closingAt: todayCheckIn.closingAt.toISOString(),
        } : null,
        unusedVoucherCount: Number(voucherCountRow?.count || 0),
      } as any;
    }
  });

  api.route({
    method: 'get',
    path: '/me/sessions',
    operationId: 'getPastSessions',
    summary: 'My sessions (all statuses)',
    tags,
    auth: 'user',
    query: ListMySessionsQuery,
    response: { status: 200, description: 'Sessions', schema: page(UsageSession) },
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { usageSessions } = await import('../../db/schema/sessions.js');
      const { eq, desc } = await import('drizzle-orm');

      const rows = await db
        .select()
        .from(usageSessions)
        .where(eq(usageSessions.userId, ctx.auth!.user.id))
        .orderBy(desc(usageSessions.startedAt));

      return {
        items: rows.map((s) => {
          const plan = s.planSnapshot as any;
          const now = new Date().getTime();
          const expiresAtMs = s.expiresAt ? s.expiresAt.getTime() : null;
          let effectiveStatus = s.status;
          if (effectiveStatus === 'ACTIVE' && expiresAtMs && now > expiresAtMs) {
            effectiveStatus = 'EXPIRED';
          }
          const progress = {
            kind: plan.durationUnit === 'HOURS' ? 'HOURLY' : plan.dayCountingMode || 'SINGLE_DAY',
            daysUsed: s.daysUsed,
            daysTotal: plan.durationUnit === 'DAYS' ? plan.durationValue : null,
            daysRemaining: plan.durationUnit === 'DAYS' ? Math.max(0, plan.durationValue - (s.daysUsed || 0)) : null,
            remainingSeconds: expiresAtMs ? Math.max(0, Math.floor((expiresAtMs - now) / 1000)) : null,
            attendingToday: false,
            displayText: plan.durationUnit === 'HOURS' ? 'Hourly session' : `Day ${s.daysUsed || 1} of ${plan.durationValue}`,
          };
          return {
            id: s.id,
            status: s.status,
            effectiveStatus,
            plan,
            voucherId: s.voucherId,
            purchaseId: s.purchaseSessionId,
            startedAt: s.startedAt.toISOString(),
            startBusinessDate: s.startBusinessDate,
            expiresAt: s.expiresAt?.toISOString() ?? null,
            currentAccessEndsAt: s.expiresAt?.toISOString() ?? null,
            shortenedFromMinutes: s.shortenedFromMinutes ?? null,
            terminatedAt: s.terminatedAt?.toISOString() ?? null,
            terminationReason: s.terminationReason ?? null,
            progress,
          };
        }),
        total: rows.length,
        page: 1,
        pageSize: rows.length,
      } as any;
    },
  });
}

export function registerAdminSessionRoutes(api: ApiRouter) {
  const checkInTags = ['Admin · Check-in'];
  const tags = ['Admin · Sessions'];

  api.route({
    method: 'get',
    path: '/check-in/:voucherIdOrCode',
    operationId: 'getCheckInDetails',
    summary: 'First check-in screen: voucher, payment evidence, eligibility, proposed access',
    description:
      'Read-only. Also used for returning customers: if the voucher is REDEEMED, `activeSession` points at the session to check into.',
    tags: checkInTags,
    auth: 'admin',
    params: CheckInLookupParams,
    response: { status: 200, description: 'Check-in details', schema: CheckInDetails },
    errors: ['NOT_FOUND'],
  });

  api.route({
    method: 'post',
    path: '/check-in/confirm',
    operationId: 'confirmAndCheckIn',
    summary: 'Verify payment, redeem voucher, start session and record first attendance',
    description: [
      'All-or-nothing (§10.2): purchase → VERIFIED, voucher → REDEEMED, usage session created, first check-in, audit entry and activation email.',
      'Rechecks everything at commit: account status, latest receipt, voucher, amount, payment reference reuse, opening hours, active session and the shortened-time acknowledgement.',
      'Repeating a completed activation returns the existing result with `alreadyActivated: true`.',
    ].join('\n\n'),
    tags: checkInTags,
    auth: 'admin',
    idempotent: true,
    body: ConfirmAndCheckInBody,
    response: { status: 201, description: 'Activated', schema: ConfirmAndCheckInResult },
    errors: [
      'NOT_FOUND',
      'ACCOUNT_INACTIVE',
      'RECEIPT_CHANGED',
      'PAYMENT_AMOUNT_MISMATCH',
      'PAYMENT_ALREADY_USED',
      'VOUCHER_REVOKED',
      'VOUCHER_REDEEMED',
      'USER_HAS_ACTIVE_SESSION',
      'OUTSIDE_OPENING_HOURS',
      'INSUFFICIENT_TIME_BEFORE_CLOSING',
      'INVALID_STATE',
    ],
  });

  api.route({
    method: 'post',
    path: '/sessions/:id/check-in',
    operationId: 'checkInExistingSession',
    summary: "Record today's attendance on an existing session",
    description:
      'Idempotent per WAT date: a repeat arrival returns the existing record without using another day (§3.6, §4.5).',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    response: {
      status: 200,
      description: 'Attendance recorded or returned',
      schema: CheckInExistingResult,
    },
    errors: [
      'NOT_FOUND',
      'ACCOUNT_INACTIVE',
      'SESSION_EXPIRED',
      'SESSION_TERMINATED',
      'OUTSIDE_OPENING_HOURS',
    ],
  });

  api.route({
    method: 'get',
    path: '/sessions/active',
    operationId: 'listActiveSessions',
    summary: 'Sessions with remaining validity, including absent customers',
    tags,
    auth: 'admin',
    query: AdminListActiveSessionsQuery,
    response: { status: 200, description: 'Active sessions', schema: page(AdminSession) },
  });

  api.route({
    method: 'get',
    path: '/sessions',
    operationId: 'listPastSessions',
    summary: 'Expired and terminated sessions',
    tags,
    auth: 'admin',
    query: AdminListPastSessionsQuery,
    response: { status: 200, description: 'Past sessions', schema: page(AdminSession) },
  });

  api.route({
    method: 'get',
    path: '/sessions/:id',
    operationId: 'getSession',
    summary: 'Session detail: terms, payment and voucher links, attendance dates',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Session', schema: AdminSessionDetail },
    errors: ['NOT_FOUND'],
  });

  api.route({
    method: 'post',
    path: '/sessions/:id/terminate',
    operationId: 'terminateSession',
    summary: 'End access immediately',
    description: 'Keeps the purchase, voucher and attendance history.',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    body: TerminateSessionBody,
    response: { status: 200, description: 'Terminated', schema: AdminSessionDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
  });

  api.route({
    method: 'get',
    path: '/check-ins/today',
    operationId: 'listTodayCheckIns',
    summary: "Today's attendance (WAT)",
    description: 'A record of arrivals; not a live occupancy count (§2.1).',
    tags,
    auth: 'admin',
    query: TodayCheckInsQuery,
    response: { status: 200, description: 'Check-ins', schema: page(TodayCheckIn) },
  });
}
