import {
  myActiveSession,
  adminSession,
  checkInDetails,
  listSessions,
  todayCheckIns,
} from './read.js';
import { confirmCheckIn, checkInExisting, checkInPurchase, terminateSession } from './check-in.js';
import { businessDate as watBusinessDate } from '../../lib/time.js';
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
    handler: async ({ auth }) => myActiveSession(auth!.user.id),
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
    handler: async ({ query, auth }) =>
      page(UsageSession).parse(await listSessions(query, 'mine', auth!.user.id)),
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
    handler: async ({ params }) => CheckInDetails.parse(await checkInDetails(params.purchaseId)),
  });

  api.route({
    method: 'post',
    path: '/check-in/confirm',
    operationId: 'confirmAndCheckIn',
    summary: 'Verify payment, start session and record first attendance',
    description: [
      'All-or-nothing (§10.2): payment order verified, usage session created, first check-in, audit entry and activation email.',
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
    handler: async (ctx) => ConfirmAndCheckInResult.parse(await confirmCheckIn(ctx)),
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
    handler: async (ctx) => CheckInExistingResult.parse(await checkInExisting(ctx)),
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
    handler: async ({ query }) => page(AdminSession).parse(await listSessions(query, 'active')),
  });

  api.route({
    method: 'get',
    path: '/sessions/pending',
    operationId: 'listPendingSessions',
    summary: 'Verified purchases awaiting check-in',
    tags,
    auth: 'admin',
    response: {
      status: 200,
      description: 'Pending sessions',
      schema: z.object({ items: z.array(z.any()) }),
    },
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
        customer: user
          ? {
              id: user.id,
              name: user.name,
              email: user.email,
              phone: user.phone,
            }
          : { id: p.userId, name: 'Unknown', email: 'unknown', phone: 'Unknown' },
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
    body: z.object({
      purchaseId: Id,
      acknowledgedShortenedMinutes: z.int().nonnegative().optional(),
    }),
    errors: [
      'NOT_FOUND',
      'INVALID_STATE',
      'ACCOUNT_INACTIVE',
      'OUTSIDE_OPENING_HOURS',
      'USER_HAS_ACTIVE_SESSION',
      'INSUFFICIENT_TIME_BEFORE_CLOSING',
      'SESSION_EXPIRED',
      'SESSION_TERMINATED',
    ],
    response: {
      status: 200,
      description: 'Checked in',
      schema: z.object({ success: z.boolean(), session: z.any() }),
    },
    handler: async (ctx) =>
      checkInPurchase(
        ctx.body.purchaseId,
        ctx.auth!.user.id,
        ctx.body.acknowledgedShortenedMinutes,
      ),
  });

  api.route({
    method: 'get',
    path: '/sessions',
    operationId: 'listPastSessions',
    summary: 'Past and current sessions',
    description:
      'Every session, including active ones. Narrow with `status` (ACTIVE, EXPIRED or TERMINATED).',
    tags,
    auth: 'admin',
    query: AdminListPastSessionsQuery,
    response: { status: 200, description: 'Past sessions', schema: page(AdminSession) },
    handler: async ({ query }) => page(AdminSession).parse(await listSessions(query, 'past')),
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
    handler: async ({ params }) =>
      AdminSessionDetail.parse(await adminSession(params.id, undefined, true)),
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
    response: {
      status: 200,
      description: 'Terminated',
      schema: z.object({ success: z.boolean() }).passthrough(),
    },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
    handler: terminateSession,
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
    handler: async ({ query }) => todayCheckIns(query),
  });
}
