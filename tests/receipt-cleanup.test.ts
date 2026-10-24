import { and, eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
// @ts-expect-error Test helper is a standalone JS module.
import { startLocalS3 } from '../scripts/local-s3.mjs';
// @ts-expect-error Test helper is a standalone JS module.
import { startLocalSupabaseStorage } from '../scripts/local-supabase-storage.mjs';
import { createApp } from '../src/create-app.js';
import { env } from '../src/config/env.js';
import { closeDb, getDb } from '../src/db/client.js';
import {
  adminActions,
  checkIns,
  purchaseReceipts,
  purchaseSessions,
  usageSessions,
} from '../src/db/schema/index.js';
import { receiptStorage } from '../src/lib/storage.js';
import { createPlan, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=',
  'base64',
);
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
let s3: any;
let supabase: any;
const saved = { ...env };
let admin: Awaited<ReturnType<typeof createUser>>;
let adminHeaders: Record<string, string>;

beforeAll(async () => {
  s3 = await startLocalS3();
  supabase = await startLocalSupabaseStorage();
  Object.assign(env, s3.settings, { S3_FORCE_PATH_STYLE: true }, supabase.settings);
});
beforeEach(async () => {
  admin = await createUser({ type: 'ADMIN' });
  adminHeaders = await loginHeaders(admin.id);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  for (const key of Object.keys(env) as (keyof typeof env)[]) delete env[key];
  Object.assign(env, saved);
  await s3?.close();
  await supabase?.close();
  await closeDb();
});

async function order(quantity = 1) {
  const customer = await createUser();
  const headers = await loginHeaders(customer.id);
  const plan = await createPlan();
  const res = await request(app)
    .post('/v1/purchases/checkout')
    .set(headers)
    .set('Idempotency-Key', uuidv7())
    .attach('receipt', png, { filename: 'r.png', contentType: 'image/png' })
    .field('items', JSON.stringify([{ planId: plan.id, quantity }]))
    .expect(201);
  return { customer, headers, purchases: res.body.purchases as any[] };
}
async function verify(o: Awaited<ReturnType<typeof order>>) {
  await db
    .update(purchaseSessions)
    .set({ status: 'VERIFIED', reviewedAt: ago(200) })
    .where(eq(purchaseSessions.paymentReference, o.purchases[0].paymentReference));
}
async function pass(
  purchase: any,
  userId: string,
  s: { status: 'ACTIVE' | 'EXPIRED' | 'TERMINATED'; expiresAt?: Date | null; terminatedAt?: Date },
) {
  const [row] = await db
    .insert(usageSessions)
    .values({
      userId,
      purchaseSessionId: purchase.id,
      planSnapshot: purchase.plan,
      startedAt: ago(400),
      startBusinessDate: '2025-09-20',
      status: s.status,
      expiresAt: s.expiresAt ?? null,
      terminatedAt: s.terminatedAt ?? null,
    })
    .returning();
  return row!;
}
const preview = (days = 90) =>
  request(app)
    .get('/v1/admin/storage/receipts/cleanup')
    .set(adminHeaders)
    .query({ olderThanDays: days });
const run = (body: object = { olderThanDays: 90 }, key = uuidv7()) =>
  request(app)
    .post('/v1/admin/storage/receipts/cleanup')
    .set(adminHeaders)
    .set('Idempotency-Key', key)
    .send(body);
const receiptsOf = (o: Awaited<ReturnType<typeof order>>) =>
  db
    .select()
    .from(purchaseReceipts)
    .where(
      inArray(
        purchaseReceipts.purchaseSessionId,
        o.purchases.map((p) => p.id),
      ),
    );

describe.each([
  ['S3', 's3'],
  ['Supabase Storage', 'supabase'],
] as const)('receipt cleanup on %s', (_name, driver) => {
  beforeEach(() => {
    env.RECEIPT_STORAGE = driver;
  });
  afterEach(() => {
    env.RECEIPT_STORAGE = undefined;
  });

  it(
    'deletes files only for passes that ended before the cutoff, and keeps the rows',
    { timeout: 30_000 },
    async () => {
      const before = (await preview().expect(200)).body;
      // Eligible: expired, terminated, past its deadline, and ended per its last visit.
      const expired = await order();
      await verify(expired);
      await pass(expired.purchases[0], expired.customer.id, {
        status: 'EXPIRED',
        expiresAt: ago(120),
      });
      const terminated = await order();
      await verify(terminated);
      await pass(terminated.purchases[0], terminated.customer.id, {
        status: 'TERMINATED',
        terminatedAt: ago(100),
      });
      const lapsed = await order();
      await verify(lapsed);
      await pass(lapsed.purchases[0], lapsed.customer.id, { status: 'ACTIVE', expiresAt: ago(95) });
      const visits = await order();
      await verify(visits);
      const visitPass = await pass(visits.purchases[0], visits.customer.id, { status: 'EXPIRED' });
      await db.insert(checkIns).values({
        usageSessionId: visitPass.id,
        businessDate: '2026-06-01',
        checkedInAt: ago(146),
        checkedInBy: admin.id,
        accessEndsAt: ago(145),
        closingAt: ago(145),
      });
      // Not eligible.
      const recent = await order();
      await verify(recent);
      await pass(recent.purchases[0], recent.customer.id, {
        status: 'EXPIRED',
        expiresAt: ago(30),
      });
      const pending = await order();
      const notStarted = await order();
      await verify(notStarted);
      const running = await order();
      await verify(running);
      await pass(running.purchases[0], running.customer.id, { status: 'ACTIVE', expiresAt: null });
      const rejected = await order();
      await db
        .update(purchaseSessions)
        .set({ status: 'REJECTED', reviewedAt: ago(300) })
        .where(eq(purchaseSessions.paymentReference, rejected.purchases[0].paymentReference));
      const partly = await order(2); // one pass ended long ago, the other not started
      await verify(partly);
      await pass(partly.purchases[0], partly.customer.id, {
        status: 'EXPIRED',
        expiresAt: ago(200),
      });

      const eligible = [expired, terminated, lapsed, visits];
      const kept = [recent, pending, notStarted, running, rejected, partly];
      const p = (await preview().expect(200)).body;
      expect(p.receipts - before.receipts).toBe(4);
      expect(p.orders - before.orders).toBe(4);
      expect(p.bytes - before.bytes).toBe(4 * png.length);
      expect(new Date(p.oldestEndedAt).getTime()).toBeLessThanOrEqual(ago(145).getTime() + 1000);
      expect(new Date(p.cutoff).getTime()).toBeCloseTo(ago(90).getTime(), -4);

      const keyOf = async (o: Awaited<ReturnType<typeof order>>) =>
        (await receiptsOf(o))[0]!.storageKey!;
      const eligibleKeys = await Promise.all(eligible.map(keyOf));
      const keptKeys = await Promise.all(kept.map(keyOf));
      const res = await run({ olderThanDays: 90, reason: 'Quarterly cleanup' }).expect(200);
      // The files themselves are gone from the store; the others are untouched.
      for (const key of eligibleKeys)
        await expect(receiptStorage.download(key, 'image/png', null)).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
      for (const key of keptKeys)
        await expect(receiptStorage.download(key, 'image/png', null)).resolves.toMatchObject({
          url: expect.any(String),
        });
      if (driver === 'supabase')
        for (const key of eligibleKeys) expect(supabase.objects.has(`receipts/${key}`)).toBe(false);
      expect(res.body).toMatchObject({ olderThanDays: 90, failed: 0, remaining: 0 });
      expect(res.body.deleted).toBeGreaterThanOrEqual(4);

      for (const o of eligible) {
        const [r] = await receiptsOf(o);
        expect(r).toMatchObject({ storageKey: null, purgedAt: expect.any(Date) });
        expect(r!.checksum).toBeTruthy(); // details stay
        const p0 = o.purchases[0];
        const link = await request(app)
          .get(`/v1/me/purchases/${p0.id}/receipts/${p0.latestReceipt.id}/url`)
          .set(o.headers)
          .expect(404);
        expect(link.body.message).toMatch(/deleted after the pass ended/);
        await request(app)
          .get(`/v1/admin/purchases/${p0.id}/receipts/${p0.latestReceipt.id}/url`)
          .set(adminHeaders)
          .expect(404);
        const mine = await request(app).get(`/v1/me/purchases/${p0.id}`).set(o.headers).expect(200);
        expect(mine.body.latestReceipt.purgedAt).toEqual(expect.any(String));
        const staff = await request(app)
          .get(`/v1/admin/purchases/${p0.id}`)
          .set(adminHeaders)
          .expect(200);
        expect(staff.body.receipts[0].purgedAt).toEqual(expect.any(String));
      }
      for (const o of kept) {
        const [r] = await receiptsOf(o);
        expect(r).toMatchObject({ purgedAt: null, storageKey: expect.any(String) });
        const p0 = o.purchases[0];
        await request(app)
          .get(`/v1/me/purchases/${p0.id}/receipts/${p0.latestReceipt.id}/url`)
          .set(o.headers)
          .expect(200);
      }

      const after = (await preview().expect(200)).body;
      expect(after.purgedSoFar - before.purgedSoFar).toBeGreaterThanOrEqual(4);
      expect(after.purgedBytesSoFar - before.purgedBytesSoFar).toBeGreaterThanOrEqual(
        4 * png.length,
      );
      const [audit] = await db
        .select()
        .from(adminActions)
        .where(and(eq(adminActions.action, 'RECEIPTS_PURGED'), eq(adminActions.adminId, admin.id)));
      expect(audit).toMatchObject({
        reason: 'Quarterly cleanup',
        changes: {
          olderThanDays: 90,
          deleted: res.body.deleted,
          failed: 0,
          cutoff: res.body.cutoff,
        },
      });

      // Repeating finds nothing left to delete.
      const again = await run().expect(200);
      expect(again.body).toMatchObject({ deleted: 0, failed: 0, remaining: 0 });
    },
  );

  it('purges every receipt version of an order', async () => {
    const o = await order();
    const p0 = o.purchases[0];
    await request(app)
      .post(`/v1/admin/purchases/${p0.id}/reject`)
      .set(adminHeaders)
      .set('Idempotency-Key', uuidv7())
      .send({ reason: 'Blurry' })
      .expect(200);
    const second = await request(app)
      .post(`/v1/purchases/${p0.id}/receipts`)
      .set(o.headers)
      .set('Idempotency-Key', uuidv7())
      .attach('receipt', png, { filename: 'r2.png', contentType: 'image/png' })
      .expect(201);
    await verify(o);
    await pass(p0, o.customer.id, { status: 'EXPIRED', expiresAt: ago(91) });
    await run().expect(200);
    const rows = await db
      .select()
      .from(purchaseReceipts)
      .where(inArray(purchaseReceipts.id, [p0.latestReceipt.id, second.body.latestReceipt.id]));
    expect(rows.map((r) => r.purgedAt !== null)).toEqual([true, true]);
  });
});

describe('receipt cleanup safety', () => {
  async function endedOrder() {
    const o = await order();
    await verify(o);
    await pass(o.purchases[0], o.customer.id, { status: 'EXPIRED', expiresAt: ago(120) });
    return o;
  }

  it('enforces at least 90 days and staff access', async () => {
    await preview(30).expect(422);
    await run({ olderThanDays: 89 }).expect(422);
    await run({}).expect(422);
    const customer = await createUser();
    await request(app)
      .get('/v1/admin/storage/receipts/cleanup')
      .set(await loginHeaders(customer.id))
      .expect(403);
    await request(app)
      .post('/v1/admin/storage/receipts/cleanup')
      .set(adminHeaders)
      .send({ olderThanDays: 90 })
      .expect(422); // Idempotency-Key required
  });

  it('counts storage failures without stopping and retries them on the next run', async () => {
    const vi_ = vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
    const a = await endedOrder();
    const b = await endedOrder();
    vi_.mockRestore();
    const [ra] = await receiptsOf(a);
    const realDelete = receiptStorage.deleteMany.bind(receiptStorage);
    vi.spyOn(receiptStorage, 'deleteMany').mockImplementation(async (keys) => {
      const ok = keys.filter((k) => k !== ra!.storageKey);
      return {
        deleted: (await realDelete(ok)).deleted,
        failed: keys.filter((k) => !ok.includes(k)),
      };
    });
    const first = await run().expect(200);
    expect(first.body.failed).toBe(1);
    expect(first.body.remaining).toBeGreaterThanOrEqual(1);
    expect((await receiptsOf(a))[0]!.purgedAt).toBeNull();
    expect((await receiptsOf(b))[0]!.purgedAt).not.toBeNull();
    vi.restoreAllMocks();
    const second = await run().expect(200);
    expect(second.body).toMatchObject({ failed: 0, remaining: 0 });
    expect((await receiptsOf(a))[0]!.purgedAt).not.toBeNull();
  });

  it('replays a retried run with the same key without deleting more', async () => {
    vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
    await endedOrder();
    const deleteMany = vi.spyOn(receiptStorage, 'deleteMany');
    const key = uuidv7();
    const first = await run({ olderThanDays: 90 }, key).expect(200);
    const calls = deleteMany.mock.calls.length;
    const retry = await run({ olderThanDays: 90 }, key).expect(200);
    expect(retry.body).toEqual(first.body);
    expect(deleteMany.mock.calls.length).toBe(calls);
    await run({ olderThanDays: 120 }, key).expect(409); // same key, different input
  });
});
