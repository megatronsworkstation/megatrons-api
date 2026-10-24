import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { purchaseSessions } from '../src/db/schema/index.js';
import { createPurchase, createUser, loginHeaders } from './helpers.js';

// Own file: the realtime.send probe is cached per process, so it must run after the stub exists.
const app = createApp();
const db = getDb();
let customer: Awaited<ReturnType<typeof createUser>>;
let adminHeaders: Record<string, string>;

beforeAll(async () => {
  await db.execute(sql`create schema if not exists realtime`);
  await db.execute(
    sql`create table if not exists realtime.sent (topic text, event text, payload jsonb, private boolean)`,
  );
  await installRealtime(false);
});
beforeEach(async () => {
  customer = await createUser();
  adminHeaders = await loginHeaders((await createUser({ type: 'ADMIN' })).id);
});
afterAll(async () => {
  await db.execute(sql`drop schema if exists realtime cascade`);
  await closeDb();
});

async function installRealtime(fail: boolean) {
  await db.execute(
    fail
      ? sql`create or replace function realtime.send(payload jsonb, event text, topic text, private boolean) returns void language plpgsql as $$ begin raise exception 'realtime down'; end $$`
      : sql`create or replace function realtime.send(payload jsonb, event text, topic text, private boolean) returns void language sql as $$ insert into realtime.sent values (topic, event, payload, private) $$`,
  );
}

describe('Supabase realtime broadcasts', () => {
  async function pending() {
    const { purchase } = await createPurchase(customer.id);
    return purchase;
  }
  const verify = (id: string) =>
    request(app)
      .post(`/v1/admin/purchases/${id}/verify`)
      .set(adminHeaders)
      .set('Idempotency-Key', uuidv7())
      .send({});

  it('broadcasts to the customer and admin topics inside the business transaction', async () => {
    const p = await pending();
    await verify(p.id).expect(200);
    const sent = await db.execute<{ topic: string; event: string; payload: any; private: boolean }>(
      sql`select * from realtime.sent where payload->>'purchaseId' = ${p.id}`,
    );
    expect(sent.rows.map((r) => `${r.topic} ${r.event}`).sort()).toEqual([
      'admin:events PURCHASE_VERIFIED',
      `customer:${customer.id} PURCHASE_VERIFIED`,
    ]);
    // Private channels only: just the readers the realtime.messages policies allow.
    expect(sent.rows.map((r) => r.private)).toEqual([true, true]);
    // The admin topic carries ids only.
    const toAdmin = sent.rows.find((r) => r.topic === 'admin:events')!;
    expect(Object.keys(toAdmin.payload).sort()).toEqual(['at', 'purchaseId', 'type', 'userId']);
    const toCustomer = sent.rows.find((r) => r.topic.startsWith('customer:'))!;
    expect(toCustomer.payload).toMatchObject({
      paymentReference: p.paymentReference,
      status: 'VERIFIED',
      planTitle: p.planSnapshot.title,
    });
  });

  it('keeps the business write when the broadcast fails', async () => {
    await installRealtime(true);
    const p = await pending();
    await verify(p.id).expect(200);
    const [row] = await db.select().from(purchaseSessions).where(eq(purchaseSessions.id, p.id));
    expect(row!.status).toBe('VERIFIED');
  });
});
