import { z } from 'zod';
import type { ApiRouter } from '../../http/route.js';
import { Id, IdParams, page } from '../../http/schemas.js';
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

      
      let mappedSession = null;
      if (session) {
        const rawPlan = (session.planSnapshot || {}) as any;
        const rawPerks = Array.isArray(rawPlan?.perks) ? rawPlan.perks : [];
        const normalizedPerks = rawPerks.map((pr: any) =>
          typeof pr === 'string'
            ? { key: pr, label: pr }
            : { key: pr?.key || pr?.label || 'perk', label: pr?.label || pr?.key || 'perk' },
        );
        const plan = {
          planId: rawPlan.planId || rawPlan.id || 'plan',
          title: rawPlan.title || 'Workspace Plan',
          icon: rawPlan.icon || 'clock',
          color: rawPlan.color || '#F59E0B',
          priceKobo: rawPlan.priceKobo || 0,
          currency: 'NGN' as const,
          durationValue: rawPlan.durationValue || 1,
          durationUnit: rawPlan.durationUnit || 'HOURS',
          dayCountingMode: rawPlan.dayCountingMode || null,
          perks: normalizedPerks,
        };

        const { hoursFor } = await import('../../lib/time.js');
        const { config } = await import('../../config/index.js');
        const todayHours = hoursFor(businessDate, config.schedule);
        const endOfDay = todayHours?.closesAt || new Date(new Date(businessDate + 'T23:59:59.999Z').getTime());

        const isHourly = plan.durationUnit === 'HOURS';
        let effectiveExpiresAt = session.expiresAt;
        if (!isHourly) {
          // Daily or multi-day pass: access ends at close of day / end of today!
          effectiveExpiresAt = todayCheckIn?.accessEndsAt || todayHours?.closesAt || endOfDay;
        } else if (todayHours?.closesAt && effectiveExpiresAt && effectiveExpiresAt > todayHours.closesAt) {
          effectiveExpiresAt = todayHours.closesAt;
        }

        const now = serverNow.getTime();
        const expiresAtMs = effectiveExpiresAt ? effectiveExpiresAt.getTime() : null;
        let effectiveStatus = session.status;
        if (effectiveStatus === 'ACTIVE' && expiresAtMs && now > expiresAtMs) {
          effectiveStatus = 'EXPIRED';
        }
        
        const attendingToday = !!todayCheckIn;
        
        const progress = {
          kind: isHourly ? 'HOURLY' : plan.dayCountingMode || 'SINGLE_DAY',
          daysUsed: session.daysUsed ?? null,
          daysTotal: !isHourly ? plan.durationValue : null,
          daysRemaining: !isHourly ? Math.max(0, plan.durationValue - (session.daysUsed || 0)) : null,
          remainingSeconds: expiresAtMs ? Math.max(0, Math.floor((expiresAtMs - now) / 1000)) : null,
          attendingToday,
          displayText: isHourly ? 'Hourly session' : `Day ${session.daysUsed || 1} of ${plan.durationValue}`,
        };

        mappedSession = {
          id: session.id,
          status: session.status,
          effectiveStatus,
          plan,
          planSnapshot: plan,
          purchaseId: session.purchaseSessionId,
          startedAt: session.startedAt.toISOString(),
          startBusinessDate: session.startBusinessDate,
          expiresAt: effectiveExpiresAt?.toISOString() ?? null,
          currentAccessEndsAt: effectiveExpiresAt?.toISOString() ?? null,
          todayClosingAt: todayHours?.closesAt?.toISOString() ?? null,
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
        unusedVoucherCount: 0,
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

      const items = rows.map((s) => {
        const rawPlan = (s.planSnapshot || {}) as any;
        const rawPerks = Array.isArray(rawPlan?.perks) ? rawPlan.perks : [];
        const normalizedPerks = rawPerks.map((pr: any) =>
          typeof pr === 'string'
            ? { key: pr, label: pr }
            : { key: pr?.key || pr?.label || 'perk', label: pr?.label || pr?.key || 'perk' },
        );
        const plan = {
          planId: rawPlan.planId || rawPlan.id || 'plan',
          title: rawPlan.title || 'Workspace Plan',
          icon: rawPlan.icon || 'clock',
          color: rawPlan.color || '#F59E0B',
          priceKobo: rawPlan.priceKobo || 0,
          currency: 'NGN' as const,
          durationValue: rawPlan.durationValue || 1,
          durationUnit: rawPlan.durationUnit || 'HOURS',
          dayCountingMode: rawPlan.dayCountingMode || null,
          perks: normalizedPerks,
        };

        const now = new Date().getTime();
        const expiresAtMs = s.expiresAt ? s.expiresAt.getTime() : null;
        let effectiveStatus = s.status;
        if (effectiveStatus === 'ACTIVE' && expiresAtMs && now > expiresAtMs) {
          effectiveStatus = 'EXPIRED';
        }
        const progress = {
          kind: plan.durationUnit === 'HOURS' ? 'HOURLY' : plan.dayCountingMode || 'SINGLE_DAY',
          daysUsed: s.daysUsed ?? null,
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
          planSnapshot: plan,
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
      });

      return {
        items,
        nextCursor: null,
      } as any;
    },
  });
}

export function registerAdminSessionRoutes(api: ApiRouter) {
  const checkInTags = ['Admin · Check-in'];
  const tags = ['Admin · Sessions'];

  api.route({
    method: 'get',
    path: '/check-in/:purchaseId',
    operationId: 'getCheckInDetails',
    summary: 'First check-in screen: payment evidence, eligibility, proposed access',
    description:
      'Read-only. Also used for returning customers: if the purchase is already activated, `activeSession` points at the session to check into.',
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
    summary: 'Verify payment, start session and record first attendance',
    description: [
      'All-or-nothing (§10.2): purchase → VERIFIED → REDEEMED, usage session created, first check-in, audit entry and activation email.',
      'Rechecks everything at commit: account status, latest receipt, amount, payment reference reuse, opening hours, active session and the shortened-time acknowledgement.',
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
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { usageSessions } = await import('../../db/schema/sessions.js');
      const { users } = await import('../../db/schema/users.js');
      const { eq, desc } = await import('drizzle-orm');

      const rows = await db
        .select({
          session: usageSessions,
          user: users,
        })
        .from(usageSessions)
        .leftJoin(users, eq(users.id, usageSessions.userId))
        .where(eq(usageSessions.status, 'ACTIVE'))
        .orderBy(desc(usageSessions.startedAt));

      const now = Date.now();

      const items = rows.map(({ session: s, user }) => {
        const plan = s.planSnapshot as any;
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
          attendingToday: true,
          displayText: plan.durationUnit === 'HOURS' ? 'Hourly session' : `Day ${s.daysUsed || 1} of ${plan.durationValue}`,
        };

        return {
          id: s.id,
          status: s.status,
          effectiveStatus,
          plan,
          purchaseId: s.purchaseSessionId,
          startedAt: s.startedAt.toISOString(),
          startBusinessDate: s.startBusinessDate,
          expiresAt: s.expiresAt?.toISOString() ?? null,
          currentAccessEndsAt: s.expiresAt?.toISOString() ?? null,
          shortenedFromMinutes: s.shortenedFromMinutes ?? null,
          terminatedAt: s.terminatedAt?.toISOString() ?? null,
          terminationReason: s.terminationReason ?? null,
          progress,
          customer: user ? {
            id: user.id,
            name: user.name,
            email: user.email,
            phone: user.phone,
          } : { id: s.userId, name: 'Unknown', email: 'unknown', phone: 'Unknown' },
        };
      });

      return {
        items,
        nextCursor: null,
      } as any;
    },
  });

  api.route({
    method: 'get',
    path: '/sessions/pending',
    operationId: 'listPendingSessions',
    summary: 'Verified purchases awaiting check-in',
    tags,
    auth: 'admin',
    response: { status: 200, description: 'Pending sessions', schema: z.object({ items: z.array(z.any()) }) },
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { purchaseSessions } = await import('../../db/schema/purchases.js');
      const { usageSessions } = await import('../../db/schema/sessions.js');
      const { users } = await import('../../db/schema/users.js');
      const { eq, and, isNull, desc } = await import('drizzle-orm');

      const rows = await db
        .select({
          purchase: purchaseSessions,
          session: usageSessions,
          user: users,
        })
        .from(purchaseSessions)
        .leftJoin(usageSessions, eq(usageSessions.purchaseSessionId, purchaseSessions.id))
        .leftJoin(users, eq(users.id, purchaseSessions.userId))
        .where(and(eq(purchaseSessions.status, 'VERIFIED'), isNull(usageSessions.id)))
        .orderBy(desc(purchaseSessions.createdAt));

      const items = rows.map(({ purchase: p, user }) => ({
        id: p.id,
        purchaseId: p.id,
        status: 'pending',
        userId: p.userId,
        customer: user ? {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
        } : { id: p.userId, name: 'Unknown', email: 'unknown', phone: 'Unknown' },
        plan: p.planSnapshot,
        paymentReference: p.paymentReference,
        expectedAmountKobo: p.expectedAmountKobo,
        submittedAt: p.submittedAt?.toISOString() ?? null,
        createdAt: p.createdAt.toISOString(),
      }));

      return { items } as any;
    },
  });

  api.route({
    method: 'post',
    path: '/sessions/check-in',
    operationId: 'checkInCustomer',
    summary: 'Check in a customer with a verified purchase',
    tags,
    auth: 'admin',
    body: z.object({ purchaseId: Id }),
    response: { status: 200, description: 'Checked in', schema: z.object({ success: z.boolean(), session: z.any() }) },
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { purchaseSessions } = await import('../../db/schema/purchases.js');
      const { usageSessions, checkIns } = await import('../../db/schema/sessions.js');
      const { users } = await import('../../db/schema/users.js');
      const { eq, and } = await import('drizzle-orm');
      const { AppError } = await import('../../lib/errors.js');

      const purchaseId = ctx.body.purchaseId;

      const [purchase] = await db
        .select()
        .from(purchaseSessions)
        .where(eq(purchaseSessions.id, purchaseId));

      if (!purchase) throw new AppError('NOT_FOUND', 'Purchase not found');
      if (purchase.status !== 'VERIFIED') throw new AppError('INVALID_STATE', 'Payment is not verified');

      const [existingSession] = await db
        .select()
        .from(usageSessions)
        .where(eq(usageSessions.purchaseSessionId, purchase.id));

      if (existingSession) {
        return { success: true, session: existingSession, message: 'Already checked in' } as any;
      }

      // Expire past active sessions or reject if active
      const existingActives = await db
        .select()
        .from(usageSessions)
        .where(and(eq(usageSessions.userId, purchase.userId), eq(usageSessions.status, 'ACTIVE')));

      for (const act of existingActives) {
        if (act.expiresAt && act.expiresAt.getTime() < Date.now()) {
          await db.update(usageSessions).set({ status: 'EXPIRED' }).where(eq(usageSessions.id, act.id));
        } else {
          throw new AppError('INVALID_STATE', 'Customer already has an active session.');
        }
      }

      const plan = purchase.planSnapshot as any;
      const startedAt = new Date();
      const startBusinessDate = startedAt.toISOString().split('T')[0] as string;

      const { hoursFor } = await import('../../lib/time.js');
      const { config } = await import('../../config/index.js');
      const todayHours = hoursFor(startBusinessDate, config.schedule);
      const endOfDay = todayHours?.closesAt || new Date(new Date(startBusinessDate + 'T23:59:59.999Z').getTime());

      let expiresAt: Date | null = null;
      if (plan.durationUnit === 'HOURS') {
        expiresAt = new Date(startedAt.getTime() + (plan.durationValue || 1) * 60 * 60 * 1000);
        if (todayHours?.closesAt && expiresAt > todayHours.closesAt) {
          expiresAt = todayHours.closesAt;
        }
      } else {
        // Daily plans or check-ins: access is until closing / end of day, not 24 hours!
        expiresAt = endOfDay;
      }

      let checkedInBy = purchase.userId;
      if (ctx.auth?.user?.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ctx.auth.user.id)) {
        const [adminUser] = await db.select({ id: users.id }).from(users).where(eq(users.id, ctx.auth.user.id));
        if (adminUser) checkedInBy = adminUser.id;
      }

      const [session] = await db.insert(usageSessions).values({
        userId: purchase.userId,
        purchaseSessionId: purchase.id,
        planSnapshot: purchase.planSnapshot,
        status: 'ACTIVE',
        startedAt,
        startBusinessDate,
        expiresAt,
        daysUsed: 1,
      }).returning();

      await db.insert(checkIns).values({
        usageSessionId: session!.id,
        businessDate: startBusinessDate,
        checkedInAt: startedAt,
        checkedInBy,
        accessEndsAt: expiresAt,
        closingAt: todayHours?.closesAt || endOfDay,
      });

      const { emitCustomerEvent, emitAdminEvent } = await import('../../lib/events.js');
      await emitCustomerEvent(db, {
        userId: purchase.userId,
        type: 'SESSION_STARTED',
        payload: {
          sessionId: session!.id,
          purchaseId: purchase.id,
          status: 'ACTIVE',
          startedAt: startedAt.toISOString(),
          expiresAt: expiresAt?.toISOString() ?? null,
          plan: plan,
        },
      });
      await emitAdminEvent(db, 'SESSION_STARTED', {
        sessionId: session!.id,
        userId: purchase.userId,
        status: 'ACTIVE',
      });

      return { success: true, session } as any;
    },
  });


  api.route({
    method: 'get',
    path: '/sessions',
    operationId: 'listPastSessions',
    summary: 'Past and current sessions',
    tags,
    auth: 'admin',
    query: AdminListPastSessionsQuery,
    response: { status: 200, description: 'Past sessions', schema: page(AdminSession) },
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { usageSessions, checkIns } = await import('../../db/schema/sessions.js');
      const { users } = await import('../../db/schema/users.js');
      const { eq, desc, and, gte, lte } = await import('drizzle-orm');

      const conditions: any[] = [];
      if (ctx.query?.status) {
        conditions.push(eq(usageSessions.status, ctx.query.status));
      }
      if (ctx.query?.userId) {
        conditions.push(eq(usageSessions.userId, ctx.query.userId));
      }
      if (ctx.query?.startedFrom) {
        conditions.push(gte(usageSessions.startBusinessDate, ctx.query.startedFrom));
      }
      if (ctx.query?.startedTo) {
        conditions.push(lte(usageSessions.startBusinessDate, ctx.query.startedTo));
      }

      const rows = await db
        .select({
          session: usageSessions,
          customer: users,
        })
        .from(usageSessions)
        .leftJoin(users, eq(users.id, usageSessions.userId))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(usageSessions.startedAt));

      const staffMap = new Map<string, string>();
      if (rows.length > 0) {
        const checkInRows = await db
          .select({
            sessionId: checkIns.usageSessionId,
            staffName: users.name,
            staffEmail: users.email,
          })
          .from(checkIns)
          .leftJoin(users, eq(users.id, checkIns.checkedInBy))
          .orderBy(desc(checkIns.checkedInAt));

        for (const cr of checkInRows) {
          if (!staffMap.has(cr.sessionId)) {
            staffMap.set(cr.sessionId, cr.staffName || cr.staffEmail || 'Staff');
          }
        }
      }

      const now = Date.now();
      const items = rows.map(({ session: s, customer }) => {
        const plan = s.planSnapshot as any;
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
          attendingToday: true,
          displayText: plan.durationUnit === 'HOURS' ? 'Hourly session' : `Day ${s.daysUsed || 1} of ${plan.durationValue}`,
        };

        return {
          id: s.id,
          status: s.status,
          effectiveStatus,
          plan,
          purchaseId: s.purchaseSessionId,
          startedAt: s.startedAt.toISOString(),
          startBusinessDate: s.startBusinessDate,
          expiresAt: s.expiresAt?.toISOString() ?? null,
          currentAccessEndsAt: s.expiresAt?.toISOString() ?? null,
          shortenedFromMinutes: s.shortenedFromMinutes ?? null,
          terminatedAt: s.terminatedAt?.toISOString() ?? null,
          terminationReason: s.terminationReason ?? null,
          progress,
          authorizedBy: staffMap.get(s.id) || 'Front Desk',
          customer: customer ? {
            id: customer.id,
            name: customer.name,
            email: customer.email,
            phone: customer.phone,
          } : { id: s.userId, name: 'Unknown', email: 'unknown', phone: 'Unknown' },
        };
      });

      return {
        items,
        nextCursor: null,
      } as any;
    },
  });

  api.route({
    method: 'get',
    path: '/sessions/:id',
    operationId: 'getSession',
    summary: 'Session detail: terms, payment links, attendance dates',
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
    response: { status: 200, description: 'Terminated', schema: z.object({ success: z.boolean() }).passthrough() },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { usageSessions } = await import('../../db/schema/sessions.js');
      const { users } = await import('../../db/schema/users.js');
      const { eq } = await import('drizzle-orm');
      const { AppError } = await import('../../lib/errors.js');

      const sessionId = ctx.params.id;
      const [session] = await db.select().from(usageSessions).where(eq(usageSessions.id, sessionId));
      if (!session) throw new AppError('NOT_FOUND', 'Session not found');

      let terminatedBy: string | null = null;
      if (ctx.auth?.user?.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ctx.auth.user.id)) {
        const [adminUser] = await db.select({ id: users.id }).from(users).where(eq(users.id, ctx.auth.user.id));
        if (adminUser) terminatedBy = adminUser.id;
      }

      await db.update(usageSessions).set({
        status: 'TERMINATED',
        terminatedAt: new Date(),
        terminatedBy,
        terminationReason: ctx.body?.reason ?? 'Checked out by front desk',
      }).where(eq(usageSessions.id, sessionId));

      const { emitCustomerEvent, emitAdminEvent } = await import('../../lib/events.js');
      await emitCustomerEvent(db, {
        userId: session.userId,
        type: 'SESSION_TERMINATED',
        payload: {
          sessionId: session.id,
          status: 'TERMINATED',
          reason: ctx.body?.reason ?? 'Checked out by front desk',
        },
      });
      await emitAdminEvent(db, 'SESSION_TERMINATED', {
        sessionId: session.id,
        userId: session.userId,
        status: 'TERMINATED',
      });

      return { success: true } as any;
    },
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
