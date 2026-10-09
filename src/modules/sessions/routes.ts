import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
import { getActiveSession, getAdminSession, getCheckInDetails, listMySessions } from './read.js';
import { listAdminSessions, listTodayCheckIns } from './admin-list.js';
import { checkInExistingSession, confirmAndCheckIn, terminateSession } from './service.js';
import {
  ActiveSessionResponse, AdminListActiveSessionsQuery, AdminListPastSessionsQuery, AdminSession,
  AdminSessionDetail, CheckInDetails, CheckInExistingResult, CheckInLookupParams, ConfirmAndCheckInBody,
  ConfirmAndCheckInResult, ListMySessionsQuery, TerminateSessionBody, TodayCheckIn, TodayCheckInsQuery, UsageSession,
} from './schemas.js';

export function registerSessionRoutes(api: ApiRouter) {
  const tags = ['Sessions'];
  api.route({
    method: 'get', path: '/me/sessions/active', operationId: 'getActiveSession',
    summary: "My current plan, progress, today's attendance and deadlines",
    description: 'Expired and terminated sessions do not occupy the active slot. Use serverNow for countdowns; absence on an attendance-day plan does not consume a day.',
    tags, auth: 'user', response: { status: 200, description: 'Active session', schema: ActiveSessionResponse },
    errors: ['INVALID_STATE'],
    handler: async ({ auth, res }) => {
      res.set('Cache-Control', 'no-store');
      return getActiveSession(getDb(), auth!.user.id);
    },
  });
  api.route({
    method: 'get', path: '/me/sessions', operationId: 'getPastSessions', summary: 'My sessions (all statuses)',
    description: 'Scoped cursor pagination with inclusive WAT date filters. The EXPIRED filter also includes sessions past their deadline before maintenance updates their stored status.',
    tags, auth: 'user', query: ListMySessionsQuery,
    response: { status: 200, description: 'Sessions', schema: page(UsageSession) },
    errors: ['INVALID_STATE'],
    handler: async ({ auth, query, res }) => {
      res.set('Cache-Control', 'no-store');
      return listMySessions(getDb(), auth!.user.id, query);
    },
  });
}

export function registerAdminSessionRoutes(api: ApiRouter) {
  const checkInTags = ['Admin · Check-in'];
  const tags = ['Admin · Sessions'];
  api.route({
    method: 'get', path: '/check-in/:voucherIdOrCode', operationId: 'getCheckInDetails',
    summary: 'First check-in screen: voucher, payment evidence, eligibility, proposed access',
    description: 'Read-only preview. Includes the saved bank review for verified purchases. Redeemed vouchers point at their existing session, including its effective status. All conditions are checked again on writes.',
    tags: checkInTags, auth: 'admin', params: CheckInLookupParams,
    response: { status: 200, description: 'Check-in details', schema: CheckInDetails }, errors: ['NOT_FOUND', 'INVALID_STATE'],
    handler: async ({ params, res }) => {
      res.set('Cache-Control', 'no-store');
      return getCheckInDetails(getDb(), params.voucherIdOrCode);
    },
  });
  api.route({
    method: 'post', path: '/check-in/confirm', operationId: 'confirmAndCheckIn',
    summary: 'Verify payment, redeem voucher, start session and record first attendance',
    description: 'Commits bank review, redemption, activation, attendance, audit and the notification job together. Checks the latest receipt, amount, transfer reuse, customer status, opening hours, active session and shortened-time acknowledgement after locking. Already activated vouchers return their original session and first attendance without recording another visit.',
    tags: checkInTags, auth: 'admin', idempotent: true, body: ConfirmAndCheckInBody,
    response: { status: 201, description: 'Activated or existing activation', schema: ConfirmAndCheckInResult },
    errors: ['NOT_FOUND', 'ACCOUNT_INACTIVE', 'RECEIPT_CHANGED', 'PAYMENT_AMOUNT_MISMATCH', 'PAYMENT_ALREADY_USED',
      'VOUCHER_REVOKED', 'USER_HAS_ACTIVE_SESSION', 'OUTSIDE_OPENING_HOURS', 'INSUFFICIENT_TIME_BEFORE_CLOSING', 'INVALID_STATE'],
    handler: async ({ auth, body, idempotencyKey, requestId, res }) => {
      res.set('Cache-Control', 'no-store');
      return confirmAndCheckIn(getDb(), { id: auth!.user.id, requestId }, idempotencyKey!, body);
    },
  });
  api.route({
    method: 'post', path: '/sessions/:id/check-in', operationId: 'checkInExistingSession',
    summary: "Record today's attendance on an existing session",
    description: 'A new WAT date uses one attendance day. Repeated arrivals on that date return the existing record. New visit dates require new Idempotency-Key values; retry responses remain historical.',
    tags, auth: 'admin', idempotent: true, params: IdParams,
    response: { status: 200, description: 'Attendance recorded or returned', schema: CheckInExistingResult },
    errors: ['NOT_FOUND', 'ACCOUNT_INACTIVE', 'SESSION_EXPIRED', 'SESSION_TERMINATED', 'OUTSIDE_OPENING_HOURS', 'INVALID_STATE'],
    handler: async ({ auth, params, idempotencyKey, requestId }) =>
      checkInExistingSession(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!),
  });
  api.route({
    method: 'get', path: '/sessions/active', operationId: 'listActiveSessions',
    summary: 'Sessions with remaining validity, including absent customers', tags, auth: 'admin', query: AdminListActiveSessionsQuery,
    response: { status: 200, description: 'Active sessions', schema: page(AdminSession) },
    errors: ['INVALID_STATE'],
    handler: async ({ auth, query, res }) => {
      res.set('Cache-Control', 'no-store');
      return listAdminSessions(getDb(), auth!.user.id, query, 'active');
    },
  });
  api.route({
    method: 'get', path: '/sessions', operationId: 'listPastSessions', summary: 'Expired and terminated sessions',
    tags, auth: 'admin', query: AdminListPastSessionsQuery,
    response: { status: 200, description: 'Past sessions', schema: page(AdminSession) },
    errors: ['INVALID_STATE'],
    handler: async ({ auth, query, res }) => {
      res.set('Cache-Control', 'no-store');
      return listAdminSessions(getDb(), auth!.user.id, query, 'past');
    },
  });
  api.route({
    method: 'get', path: '/sessions/:id', operationId: 'getSession',
    summary: 'Session detail: terms, payment and voucher links, attendance dates', tags, auth: 'admin', params: IdParams,
    response: { status: 200, description: 'Session', schema: AdminSessionDetail }, errors: ['NOT_FOUND', 'INVALID_STATE'],
    handler: async ({ params, res }) => {
      res.set('Cache-Control', 'no-store');
      return getAdminSession(getDb(), params.id);
    },
  });
  api.route({
    method: 'post', path: '/sessions/:id/terminate', operationId: 'terminateSession', summary: 'End access immediately',
    description: 'Preserves payment, voucher and attendance history. Staff can terminate a suspended customer’s session; repeated termination preserves the original reason and actor.',
    tags, auth: 'admin', idempotent: true, params: IdParams, body: TerminateSessionBody,
    response: { status: 200, description: 'Terminated', schema: AdminSessionDetail }, errors: ['NOT_FOUND', 'SESSION_EXPIRED', 'INVALID_STATE'],
    handler: async ({ auth, params, body, idempotencyKey, requestId }) =>
      terminateSession(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!, body.reason),
  });
  api.route({
    method: 'get', path: '/check-ins/today', operationId: 'listTodayCheckIns', summary: "Today's attendance (WAT)",
    description: 'A record of arrivals; not a live occupancy count.', tags, auth: 'admin', query: TodayCheckInsQuery,
    response: { status: 200, description: 'Check-ins', schema: page(TodayCheckIn) },
    handler: async ({ auth, query, res }) => {
      res.set('Cache-Control', 'no-store');
      return listTodayCheckIns(getDb(), auth!.user.id, query);
    },
  });
}
