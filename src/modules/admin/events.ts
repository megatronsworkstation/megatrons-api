import { and, asc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb, type Executor } from '../../db/client.js';
import { adminEvents, authSessions, users } from '../../db/schema/index.js';
import type { ApiRouter } from '../../http/route.js';

/**
 * Admin live updates over Server-Sent Events, built for Vercel Functions:
 * - Postgres is the broker. Events are inserted in the same transaction as the action,
 *   so every instance sees them and nothing is announced that later rolls back.
 * - Each stream polls, then closes before the function's max duration. EventSource
 *   reconnects automatically and sends Last-Event-ID, so no events are missed.
 */
export const ADMIN_EVENT_TYPES = [
  'PURCHASE_SUBMITTED', // first receipt: a new pending verification
  'RECEIPT_REPLACED',
  'PURCHASE_VERIFIED',
  'PURCHASE_REJECTED',
  'VOUCHER_REVOKED',
  'SESSION_STARTED',
  'CHECK_IN_RECORDED',
  'SESSION_TERMINATED',
  'SESSION_EXPIRED',
  'USER_STATUS_CHANGED',
] as const;
export type AdminEventType = (typeof ADMIN_EVENT_TYPES)[number];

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
      'Open with `new EventSource(url, { withCredentials: true })`. Each message has `id`, `event` (one of the types below) and JSON `data` with `type`, `at` and record ids.',
      `Event types: ${ADMIN_EVENT_TYPES.map((t) => `\`${t}\``).join(', ')}.`,
      'The server closes the stream every ~4.5 minutes (Vercel function limit). The browser reconnects automatically and resumes from `Last-Event-ID`, so no events are lost. `auth-revoked` means sign in again.',
      'Treat events as "something changed" signals: refetch the affected list or record.',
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
            'id: 812-41\nevent: CHECK_IN_RECORDED\ndata: {"type":"CHECK_IN_RECORDED","at":"…","usageSessionId":"…"}\n\n',
        }),
    },
    handler: async ({ req, res, auth }) => {
      await streamAdminEvents(req, res, auth!.sessionId);
    },
  });
}
