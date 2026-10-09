import { and, asc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { getDb, type Executor } from '../../db/client.js';
import { adminEvents, authSessions, users } from '../../db/schema/index.js';
import type { ApiRouter } from '../../http/route.js';

/**
 * Admin live updates over Server-Sent Events, built for Vercel Functions:
 * - Postgres is the broker. Events are inserted in the same transaction as the action,
 *   so every instance sees them and nothing is announced that later rolls back.
 * - Each stream polls, then closes before the function's max duration. EventSource
 *   reconnects with Last-Event-ID to resume retained events. Clients refetch current
 *   records on connection and after disconnects because history is pruned.
 */
export const ADMIN_EVENT_TYPES = [
  'PLAN_CREATED',
  'PLAN_UPDATED',
  'PLAN_ARCHIVED',
  'PLAN_RESTORED',
  'PLAN_TYPE_UPDATED',
  'PURCHASE_SUBMITTED', // first receipt: a new pending verification
  'RECEIPT_REPLACED',
  'PURCHASE_VERIFIED',
  'PURCHASE_REJECTED',
  'VOUCHER_REVOKED',
  'VOUCHER_RESENT',
  'USER_CREATED',
  'USER_UPDATED',
  'CUSTOMER_INVITED',
  'SESSION_STARTED',
  'CHECK_IN_RECORDED',
  'SESSION_TERMINATED',
  'SESSION_EXPIRED',
  'USER_STATUS_CHANGED',
] as const;
export type AdminEventType = (typeof ADMIN_EVENT_TYPES)[number];

/** Current top-level JSON fields, in addition to type and at, for API consumers. */
const adminEventFields: Record<AdminEventType, string> = {
  PLAN_CREATED: 'planId, title, status',
  PLAN_UPDATED: 'planId, title, status',
  PLAN_ARCHIVED: 'planId, title, status',
  PLAN_RESTORED: 'planId, title, status',
  PLAN_TYPE_UPDATED: 'planTypeId, name',
  PURCHASE_SUBMITTED: 'purchaseId, receiptId, receiptVersion, userId',
  RECEIPT_REPLACED: 'purchaseId, receiptId, receiptVersion, userId',
  PURCHASE_VERIFIED: 'purchaseId, userId',
  PURCHASE_REJECTED: 'purchaseId, userId, voucherId',
  VOUCHER_REVOKED: 'purchaseId, voucherId; userId when explicitly revoked by staff',
  VOUCHER_RESENT: 'voucherId, purchaseId, userId (resend queued, not inbox delivery)',
  USER_CREATED: 'userId',
  USER_UPDATED: 'userId; invitationId and googleLinked=true when an invitation is claimed',
  CUSTOMER_INVITED: 'userId, invitationId (invitation queued, not inbox delivery)',
  SESSION_STARTED: 'usageSessionId, purchaseId, userId',
  CHECK_IN_RECORDED: 'usageSessionId, checkInId, userId, businessDate (WAT date)',
  SESSION_TERMINATED: 'usageSessionId, userId',
  SESSION_EXPIRED: 'usageSessionId, userId',
  USER_STATUS_CHANGED: 'userId, status',
};

/** Call inside the business transaction. Payload: ids and display fields only. */
export async function emitAdminEvent(
  db: Executor,
  type: AdminEventType,
  payload: Record<string, unknown>,
) {
  await db.insert(adminEvents).values({ type, payload });
}

export const sseTiming = {
  pollMs: 2_000,
  keepAliveMs: 15_000,
  authRecheckMs: 30_000,
  /** Below Vercel Hobby's 300 s max duration; raise with maxDuration on Pro. */
  streamMs: 270_000,
  retryMs: 3_000,
};

interface Cursor {
  txId: number;
  id: number;
}

const encodeId = (c: Cursor) => `${c.txId}-${c.id}`;
function decodeId(raw: string | undefined): Cursor | null {
  const m = raw && /^(\d{1,19})-(\d{1,19})$/.exec(raw);
  return m ? { txId: Number(m[1]), id: Number(m[2]) } : null;
}

/** Rows from transactions that finished before every in-flight one: safe to deliver in order. */
const visibleHorizon = sql`(pg_snapshot_xmin(pg_current_snapshot())::text)::bigint`;

async function fetchAfter(cursor: Cursor) {
  return getDb()
    .select()
    .from(adminEvents)
    .where(
      and(
        lt(adminEvents.txId, visibleHorizon),
        or(
          gt(adminEvents.txId, cursor.txId),
          and(eq(adminEvents.txId, cursor.txId), gt(adminEvents.id, cursor.id)),
        ),
      ),
    )
    .orderBy(asc(adminEvents.txId), asc(adminEvents.id))
    .limit(200);
}

/** Without Last-Event-ID, start from "now": only events committed from here on. */
async function startCursor(): Promise<Cursor> {
  const [row] = await getDb()
    .select({ txId: sql<string>`(pg_snapshot_xmin(pg_current_snapshot())::text)::bigint` })
    .from(sql`(select 1) as one`);
  return { txId: Number(row!.txId) - 1, id: Number.MAX_SAFE_INTEGER };
}

async function stillAuthorized(sessionId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: authSessions.id })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(
      and(
        eq(authSessions.id, sessionId),
        isNull(authSessions.revokedAt),
        gt(authSessions.expiresAt, new Date()),
        eq(users.status, 'ACTIVE'),
        eq(users.type, 'ADMIN'),
      ),
    );
  return !!row;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function streamAdminEvents(req: Request, res: Response, sessionId: string) {
  let cursor = decodeId(req.get('last-event-id')) ?? (await startCursor());

  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(`retry: ${sseTiming.retryMs}\n: connected\n\n`);

  let closed = false;
  req.on('close', () => {
    closed = true;
  });

  const deadline = Date.now() + sseTiming.streamMs;
  let lastWrite = Date.now();
  let lastAuthCheck = Date.now();

  while (!closed && Date.now() < deadline) {
    if (Date.now() - lastAuthCheck >= sseTiming.authRecheckMs) {
      lastAuthCheck = Date.now();
      if (!(await stillAuthorized(sessionId))) {
        res.write('event: auth-revoked\ndata: {}\n\n');
        break;
      }
    }

    const rows = await fetchAfter(cursor);
    for (const row of rows) {
      cursor = { txId: row.txId, id: row.id };
      const data = JSON.stringify({
        type: row.type,
        at: row.createdAt.toISOString(),
        ...row.payload,
      });
      res.write(`id: ${encodeId(cursor)}\nevent: ${row.type}\ndata: ${data}\n\n`);
      lastWrite = Date.now();
    }

    if (Date.now() - lastWrite >= sseTiming.keepAliveMs) {
      res.write(': ping\n\n');
      lastWrite = Date.now();
    }
    if (rows.length < 200) await sleep(sseTiming.pollMs);
  }

  if (!closed) res.end();
}

export function registerAdminEventRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/events',
    operationId: 'streamAdminEvents',
    summary: 'Live admin updates (Server-Sent Events)',
    description: [
      'The single live-update endpoint serves ACTIVE ADMIN accounts; there is no customer SSE stream. Open with `new EventSource(url, { withCredentials: true })` using the normal HTTP-only session cookie and an allowed frontend origin. Current SameSite=Lax cookies require a same-site app/API or reverse proxy. This GET requires no CSRF token, idempotency key or request body. Never put credentials in the URL.',
      'Each business event has an opaque SSE `id`, a named `event`, and JSON `data` containing `type`, UTC ISO 8601 `at` (recorded time), and the top-level fields below. Use `addEventListener(type, handler)`; `onmessage` alone does not receive named events. Ignore additional JSON fields. Payloads contain no voucher codes, invitation tokens or receipt URLs.',
      ['| Event | JSON fields beyond type and at |', '| --- | --- |', ...ADMIN_EVENT_TYPES.map((type) => `| \`${type}\` | ${adminEventFields[type]} |`)].join('\n'),
      'Treat events as change signals and refetch affected records/lists. Connect first, register listeners immediately and refresh current records on every `open`, including reconnects. Restart changed list pagination from its first page with the existing filters. This feed has no subscription filters and does not provide an initial dashboard snapshot.',
      'Optional request header: `Last-Event-ID` is the exact opaque ID last received. Retained events resume strictly after it; missing or malformed values start at the current database visibility boundary, with no historical replay. Transactions already in progress may appear when committed. Events are ordered by writing transaction and row ID after earlier in-flight transactions finish; long transactions can delay delivery. Do not sort by `at` or assume exactly-once client effects.',
      'The server polls about every 2 seconds, sends `: ping` comments after about 15 idle seconds, advertises `retry: 3000`, and closes each stream after about 270 seconds. Keep the same EventSource during transient errors so native reconnects retain their last ID. A recreated EventSource starts without a resume ID; there is no resume query parameter. Close it on logout/unmount. Refetch on reconnect, page reload and WAT date changes.',
      `Events are retained for ${config.jobs.adminEventRetentionDays} days through maintenance. There is no retention-gap/reset event, so old cursors cannot recover deleted events. Saved deadlines/effective status may change in reads before maintenance emits an expiry event. Refetch current state instead of relying on complete event history.`,
      'Access is rechecked about every 30 seconds. `event: auth-revoked` with `data: {}` has no new ID, type or at; close the stream, clear admin data and check sign-in/account access before reconnecting. Initial rejection is JSON: 401 UNAUTHENTICATED or 403 ACCOUNT_INACTIVE/FORBIDDEN. Native EventSource errors expose neither HTTP status nor that JSON; check GET /v1/me with credentials to distinguish access loss from connection failure.',
      'The frontend handoff guide `docs/live-updates.md` contains all payloads, refetch endpoints, listener examples and reconnect/error handling. This stream contract is source-reviewed; browser/proxy behavior and runtime tests remain unverified for this implementation.',
    ].join('\n\n'),
    tags: ['Admin · Live updates'],
    auth: 'admin',
    response: {
      status: 200,
      description: 'Event stream',
      contentType: 'text/event-stream',
      schema: z
        .string()
        .meta({
          example:
            'id: 812-41\nevent: CHECK_IN_RECORDED\ndata: {"type":"CHECK_IN_RECORDED","at":"2026-10-09T09:15:00.000Z","usageSessionId":"0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f80","checkInId":"0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f81","userId":"0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f82","businessDate":"2026-10-09"}\n\n',
        }),
    },
    handler: async ({ req, res, auth }) => {
      await streamAdminEvents(req, res, auth!.sessionId);
    },
  });
}
