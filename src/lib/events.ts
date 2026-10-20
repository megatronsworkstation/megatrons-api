import { EventEmitter } from 'node:events';
import { sql } from 'drizzle-orm';
import type { Executor } from '../db/client.js';
import { adminEvents, customerEvents } from '../db/schema/index.js';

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
  'PURCHASE_SUBMITTED',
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

export interface CustomerEventPayload {
  userId: string;
  type: CustomerEventType;
  payload: Record<string, unknown>;
}

/**
 * Emit an event to a specific customer.
 * 1. Inserts into customer_events table in the provided DB transaction.
 * 2. Broadcasts directly via Supabase Realtime using Postgres realtime.send().
 * 3. Also dispatches through in-memory bus for local testing.
 */
export async function emitCustomerEvent(
  db: Executor,
  event: CustomerEventPayload,
) {
  // 1. Audit / persistence in Postgres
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

  // 2. Broadcast natively via Supabase Realtime cluster (<40ms)
  try {
    const topic = `customer:${event.userId}`;
    const payloadJson = JSON.stringify(eventData);
    await db.execute(sql`
      SELECT realtime.send(
        ${payloadJson}::jsonb,
        ${event.type},
        ${topic},
        false
      )
    `);
  } catch (err) {
    // Graceful fallback if testing in local DB without realtime extension
    console.warn('Supabase realtime broadcast warning (customer):', err);
  }

  // 3. In-process push for dev/fallback
  realtimeBus.emit(`customer:${event.userId}`, eventData);
}

/**
 * Emit an event to the staff/admin console.
 * 1. Inserts into admin_events table.
 * 2. Broadcasts directly via Supabase Realtime (admin:events channel).
 */
export async function emitAdminEvent(
  db: Executor,
  type: AdminEventType,
  payload: Record<string, unknown>,
) {
  await db.insert(adminEvents).values({ type, payload });

  const eventData = {
    type,
    at: new Date().toISOString(),
    ...payload,
  };

  // 2. Broadcast natively via Supabase Realtime
  try {
    const payloadJson = JSON.stringify(eventData);
    await db.execute(sql`
      SELECT realtime.send(
        ${payloadJson}::jsonb,
        ${type},
        'admin:events',
        false
      )
    `);
  } catch (err) {
    console.warn('Supabase realtime broadcast warning (admin):', err);
  }

  realtimeBus.emit('admin', eventData);
}
