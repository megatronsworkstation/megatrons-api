import { and, asc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../../db/client.js';
import { authSessions, customerEvents, users } from '../../db/schema/index.js';
import type { ApiRouter } from '../../http/route.js';
import { realtimeBus, CUSTOMER_EVENT_TYPES } from '../../lib/events.js';

export const customerSseTiming = {
  pollMs: 3_000,
  keepAliveMs: 15_000,
  authRecheckMs: 30_000,
  streamMs: 270_000,
  retryMs: 2_000,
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

const visibleHorizon = sql`(pg_snapshot_xmin(pg_current_snapshot())::text)::bigint`;

async function fetchCustomerEventsAfter(userId: string, cursor: Cursor) {
  return getDb()
    .select()
    .from(customerEvents)
    .where(
      and(
        eq(customerEvents.userId, userId),
        lt(customerEvents.txId, visibleHorizon),
        or(
          gt(customerEvents.txId, cursor.txId),
          and(eq(customerEvents.txId, cursor.txId), gt(customerEvents.id, cursor.id)),
        ),
      ),
    )
    .orderBy(asc(customerEvents.txId), asc(customerEvents.id))
    .limit(100);
}

async function startCustomerCursor(): Promise<Cursor> {
  const [row] = await getDb()
    .select({ txId: sql<string>`(pg_snapshot_xmin(pg_current_snapshot())::text)::bigint` })
    .from(sql`(select 1) as one`);
  return { txId: Number(row!.txId) - 1, id: Number.MAX_SAFE_INTEGER };
}

async function isCustomerStillAuthorized(sessionId: string): Promise<boolean> {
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
      ),
    );
  return !!row;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function streamCustomerEvents(
  req: Request,
  res: Response,
  userId: string,
  sessionId: string,
) {
  let cursor = decodeId(req.get('last-event-id')) ?? (await startCustomerCursor());

  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(`retry: ${customerSseTiming.retryMs}\n: connected\n\n`);

  let closed = false;

  // 1. Instant push listener via in-memory event bus (<15ms latency)
  const eventChannel = `customer:${userId}`;
  const instantListener = (event: any) => {
    if (closed) return;
    const data = JSON.stringify(event);
    res.write(`event: ${event.type}\ndata: ${data}\n\n`);
  };

  realtimeBus.on(eventChannel, instantListener);

  req.on('close', () => {
    closed = true;
    realtimeBus.off(eventChannel, instantListener);
  });

  const deadline = Date.now() + customerSseTiming.streamMs;
  let lastWrite = Date.now();
  let lastAuthCheck = Date.now();

  // 2. Committed events since Last-Event-ID, then on every poll. The bus only reaches this
  // instance; the table covers events written by other instances.
  const deliverCommitted = async () => {
    const rows = await fetchCustomerEventsAfter(userId, cursor);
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
  };
  await deliverCommitted();

  // 3. Keep-alive, auth verification, and catch-up loop
  while (!closed && Date.now() < deadline) {
    if (Date.now() - lastAuthCheck >= customerSseTiming.authRecheckMs) {
      lastAuthCheck = Date.now();
      if (!(await isCustomerStillAuthorized(sessionId))) {
        res.write('event: auth-revoked\ndata: {}\n\n');
        break;
      }
    }

    await deliverCommitted();

    if (Date.now() - lastWrite >= customerSseTiming.keepAliveMs) {
      res.write(': ping\n\n');
      lastWrite = Date.now();
    }

    await sleep(customerSseTiming.pollMs);
  }

  realtimeBus.off(eventChannel, instantListener);
  if (!closed) res.end();
}

export function registerCustomerEventRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/me/events',
    operationId: 'streamCustomerEvents',
    summary: 'Live customer updates (Server-Sent Events)',
    description: [
      'Open with `new EventSource("/api/v1/me/events", { withCredentials: true })`.',
      `Delivers events such as ${CUSTOMER_EVENT_TYPES.map((t) => `\`${t}\``).join(', ')}.`,
      'Supports instant push (<50ms) plus automatic reconnection with Last-Event-ID replay.',
    ].join('\n\n'),
    tags: ['Profile'],
    auth: 'user',
    response: {
      status: 200,
      description: 'Customer event stream',
      contentType: 'text/event-stream',
      schema: z.string(),
    },
    handler: async ({ req, res, auth }) => {
      await streamCustomerEvents(req, res, auth!.user.id, auth!.sessionId);
    },
  });
}
