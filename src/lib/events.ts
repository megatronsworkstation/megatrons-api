import { EventEmitter } from 'node:events';
import { sql } from 'drizzle-orm';
import type { Executor } from '../db/client.js';
import { adminEvents, customerEvents } from '../db/schema/index.js';
import { logger } from './logger.js';

/** In-process event bus for local dev / testing */
export const realtimeBus = new EventEmitter();
realtimeBus.setMaxListeners(1000);

export const CUSTOMER_EVENT_TYPES = [
  'PURCHASE_VERIFIED',
  'PURCHASE_REJECTED',
  'PURCHASE_SUBMITTED',
  'CHECK_IN_RECORDED',
  'SESSION_STARTED',
  'SESSION_TERMINATED',
  'SESSION_EXPIRED',
] as const;

export type CustomerEventType = (typeof CUSTOMER_EVENT_TYPES)[number];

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
  'USER_ROLE_CHANGED',
  'DESK_SALE_RECORDED',
  'CONFIG_UPDATED',
  'CUSTOMER_PING',
] as const;

export type AdminEventType = (typeof ADMIN_EVENT_TYPES)[number];

export interface CustomerEventPayload {
  userId: string;
  type: CustomerEventType;
  payload: Record<string, unknown>;
}

/** Supabase installs realtime.send; plain Postgres (local, CI) does not. Checked once per pool. */
let realtimeAvailable: Promise<boolean> | undefined;

async function hasRealtime(db: Executor): Promise<boolean> {
  // In a savepoint too: even this probe must not be able to abort the caller's transaction.
  realtimeAvailable ??= db
    .transaction((sp) =>
      sp.execute<{ ok: boolean }>(
        sql`select to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null as ok`,
      ),
    )
    .then((r) => r.rows[0]?.ok === true)
    .catch(() => {
      realtimeAvailable = undefined;
      return false;
    });
  return realtimeAvailable;
}

/**
 * Broadcast through Supabase Realtime. realtime.send writes to realtime.messages, so the
 * broadcast commits (or rolls back) with the business transaction. It runs in a savepoint:
 * a failed broadcast must never abort the caller's transaction. Channels are private: only
 * clients whose token passes the realtime.messages policies (migration 0014) receive them.
 */
async function broadcast(db: Executor, topic: string, event: string, data: object) {
  if (!(await hasRealtime(db))) return;
  try {
    await db.transaction(async (sp) => {
      await sp.execute(
        sql`select realtime.send(${JSON.stringify(data)}::jsonb, ${event}, ${topic}, true)`,
      );
    });
  } catch (err) {
    logger.warn({ err, topic, event }, 'Supabase realtime broadcast failed');
  }
}

/**
 * Emit an event to a specific customer. Call inside the business transaction.
 * 1. Inserts into customer_events (replayed by GET /v1/me/events).
 * 2. Broadcasts on the `customer:<userId>` Supabase Realtime topic.
 * 3. Also dispatches through the in-memory bus for local testing.
 */
export async function emitCustomerEvent(db: Executor, event: CustomerEventPayload) {
  await db.insert(customerEvents).values({
    userId: event.userId,
    type: event.type,
    payload: event.payload,
  });

  const eventData = {
    type: event.type,
    userId: event.userId,
    at: new Date().toISOString(),
    ...event.payload,
  };
  await broadcast(db, `customer:${event.userId}`, event.type, eventData);
  realtimeBus.emit(`customer:${event.userId}`, eventData);
}

/**
 * `admin:events` broadcasts carry record ids only. The channel is private to staff now, but the
 * staff app only refetches on each event; full payloads stay on GET /v1/admin/events.
 */
const ADMIN_BROADCAST_KEYS = ['userId', 'purchaseId', 'usageSessionId', 'saleId', 'userName'] as const;

/**
 * Emit an event to the staff console. Call inside the business transaction.
 * 1. Inserts into admin_events (replayed by GET /v1/admin/events).
 * 2. Broadcasts ids on the `admin:events` Supabase Realtime topic.
 * Payload: ids and display fields only.
 */
export async function emitAdminEvent(
  db: Executor,
  type: AdminEventType,
  payload: Record<string, unknown>,
) {
  await db.insert(adminEvents).values({ type, payload });

  const at = new Date().toISOString();
  const ids = Object.fromEntries(
    ADMIN_BROADCAST_KEYS.filter((k) => k in payload).map((k) => [k, payload[k]]),
  );
  await broadcast(db, 'admin:events', type, { type, at, ...ids });
  realtimeBus.emit('admin', { type, at, ...payload });
}
