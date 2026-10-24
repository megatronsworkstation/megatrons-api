import { and, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
// @ts-expect-error Test helper is a standalone JS runner.
import { startLocalS3 } from '../scripts/local-s3.mjs';
import { createApp } from '../src/create-app.js';
import { env } from '../src/config/env.js';
import { config } from '../src/config/index.js';
import { closeDb, getDb } from '../src/db/client.js';
import {
  authAccounts,
  notificationJobs,
  pendingEmailChanges,
  purchaseReceipts,
  purchaseSessions,
  receiptObjects,
  requestKeys,
  usageSessions,
} from '../src/db/schema/index.js';
import { decrypt } from '../src/lib/crypto.js';
import { receiptStorage } from '../src/lib/storage.js';
import { PlunkSender, MailError } from '../src/modules/notifications/plunk.js';
import { createPlan, createUser, loginHeaders } from './helpers.js';

const app = createApp(),
  db = getDb();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=',
  'base64',
);
let s3: any,
  adminHeaders: Record<string, string>,
  customer: Awaited<ReturnType<typeof createUser>>,
  headers: Record<string, string>;
beforeAll(async () => {
  s3 = await startLocalS3();
  Object.assign(env, s3.settings, { S3_FORCE_PATH_STYLE: true });
});
beforeEach(async () => {
  adminHeaders = await loginHeaders((await createUser({ type: 'ADMIN' })).id);
  customer = await createUser();
  headers = await loginHeaders(customer.id);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  env.PLUNK_API_KEY = undefined;
});
afterAll(async () => {
  await s3?.close();
  await closeDb();
});
async function order(quantity = 1) {
  const plan = await createPlan();
  return request(app)
    .post('/v1/purchases/checkout')
    .set(headers)
    .set('Idempotency-Key', uuidv7())
    .field('items', JSON.stringify([{ planId: plan.id, quantity }]))
    .attach('file', png, { filename: 'receipt.png', contentType: 'image/png' })
    .expect(201);
}
const cron = () =>
  request(app).get('/v1/internal/cron/run').set('Authorization', 'Bearer test-cron-secret-123');
function confirm(p: any, total: number, key = uuidv7(), extra = {}) {
  return request(app)
    .post('/v1/admin/check-in/confirm')
    .set(adminHeaders)
    .set('Idempotency-Key', key)
    .send({
      purchaseId: p.id,
      reviewedReceiptId: p.latestReceipt.id,
      verifiedPaymentReference: `BANK-${p.id}`,
      paymentDestinationId: config.paymentDestinations[0]!.id,
      receivedAmountKobo: total,
      ...extra,
    });
}

describe('private receipt persistence and ownership', () => {
  it('downloads exact bytes for every item in an order and refuses another customer', async () => {
    const o = await order(2);
    for (const p of o.body.purchases) {
      const detail = await request(app).get(`/v1/me/purchases/${p.id}`).set(headers).expect(200);
      expect(detail.body.latestReceipt.id).toBe(p.latestReceipt.id);
      const signed = await request(app)
        .get(`/v1/me/purchases/${p.id}/receipts/${p.latestReceipt.id}/url`)
        .set(headers)
        .expect(200);
      expect(signed.headers['cache-control']).toBe('no-store');
      expect(signed.body.url).toContain('X-Amz-Signature');
      const file = await fetch(signed.body.url);
      expect(file.status).toBe(200);
      expect(Buffer.from(await file.arrayBuffer())).toEqual(png);
      const stranger = await createUser();
      await request(app)
        .get(`/v1/me/purchases/${p.id}/receipts/${p.latestReceipt.id}/url`)
        .set(await loginHeaders(stranger.id))
        .expect(404);
      await request(app).get(`/v1/admin/purchases/${p.id}`).set(adminHeaders).expect(200);
      await request(app)
        .get(`/v1/admin/purchases/${p.id}/receipts/${p.latestReceipt.id}/url`)
        .set(adminHeaders)
        .expect(200);
    }
  });
  it('does not accept a receipt id belonging to another order', async () => {
    const a = (await order()).body.purchases[0],
      b = (await order()).body.purchases[0];
    await request(app)
      .get(`/v1/admin/purchases/${a.id}/receipts/${b.latestReceipt.id}/url`)
      .set(adminHeaders)
      .expect(404);
  });
  it('retains an orphan journal after rollback and cleans only unreferenced objects', async () => {
    const put = vi.spyOn(receiptStorage, 'put');
    await db.execute(
      sql`create function fail_receipt_insert() returns trigger language plpgsql as $$ begin raise exception 'forced failure'; end $$`,
    );
    await db.execute(
      sql`create trigger fail_receipt_insert before insert on purchase_receipts for each row execute function fail_receipt_insert()`,
    );
    try {
      const plan = await createPlan();
      await request(app)
        .post('/v1/purchases/checkout')
        .set(headers)
        .set('Idempotency-Key', uuidv7())
        .field('items', JSON.stringify([{ planId: plan.id }]))
        .attach('file', png, { filename: 'r.png', contentType: 'image/png' })
        .expect(500);
    } finally {
      await db.execute(sql`drop trigger fail_receipt_insert on purchase_receipts`);
      await db.execute(sql`drop function fail_receipt_insert()`);
    }
    const key = put.mock.calls[0]![0];
    const orphan = await receiptStorage.download(key, 'image/png', 'r.png');
    expect((await fetch(orphan.url)).status).toBe(200);
    await db
      .update(receiptObjects)
      .set({ expiresAt: new Date(0) })
      .where(eq(receiptObjects.storageKey, key));
    const good = (await order()).body.purchases[0];
    const [receipt] = await db
      .select()
      .from(purchaseReceipts)
      .where(eq(purchaseReceipts.id, good.latestReceipt.id));
    await db
      .update(receiptObjects)
      .set({ expiresAt: new Date(0) })
      .where(eq(receiptObjects.storageKey, receipt!.storageKey!));
    await cron().expect(200);
    expect((await fetch(orphan.url)).status).toBe(404);
    const kept = await receiptStorage.download(receipt!.storageKey!, 'image/png', 'r.png');
    expect((await fetch(kept.url)).status).toBe(200);
  });
  it('rolls back a failed storage write and permits retry with the same key', async () => {
    const plan = await createPlan(),
      key = uuidv7();
    const upload = () =>
      request(app)
        .post('/v1/purchases/checkout')
        .set(headers)
        .set('Idempotency-Key', key)
        .field('items', JSON.stringify([{ planId: plan.id }]))
        .attach('file', png, { filename: 'r.png', contentType: 'image/png' });
    vi.spyOn(receiptStorage, 'put').mockRejectedValueOnce(new Error('storage down'));
    await upload().expect(500);
    expect(
      await db.select().from(purchaseSessions).where(eq(purchaseSessions.userId, customer.id)),
    ).toHaveLength(0);
    expect(await db.select().from(requestKeys).where(eq(requestKeys.key, key))).toHaveLength(0);
    await upload().expect(201);
  });
});

describe('customer administration and verified email changes', () => {
  it('creates, lists, reads, updates, suspends, reactivates and deactivates a customer', async () => {
    const email = `${uuidv7()}@test.local`;
    const made = await request(app)
      .post('/v1/admin/users')
      .set(adminHeaders)
      .send({
        name: 'Managed Customer',
        email,
        phone: '08011111111',
        sendInvitation: true,
        role: 'ADMIN',
      })
      .expect(201);
    const id = made.body.id;
    expect(made.body.role).toBe('USER');
    await request(app)
      .post('/v1/admin/users')
      .set(adminHeaders)
      .send({ name: 'Duplicate', email })
      .expect(409);
    expect(
      await db.select().from(notificationJobs).where(eq(notificationJobs.userId, id)),
    ).toHaveLength(1);
    const list = await request(app)
      .get('/v1/admin/users')
      .set(adminHeaders)
      .query({ search: email, status: 'ACTIVE', role: 'USER', limit: 1 })
      .expect(200);
    expect(list.body.items.map((u: any) => u.id)).toEqual([id]);
    await request(app).get(`/v1/admin/users/${id}`).set(adminHeaders).expect(200);
    await request(app)
      .patch(`/v1/admin/users/${id}`)
      .set(adminHeaders)
      .send({ name: 'Changed Name', phone: null })
      .expect(200);
    const cookie = await loginHeaders(id);
    await request(app)
      .post(`/v1/admin/users/${id}/suspend`)
      .set(adminHeaders)
      .send({ reason: 'Review' })
      .expect(200);
    await request(app).get('/v1/me').set(cookie).expect(401);
    await request(app)
      .post(`/v1/admin/users/${id}/reactivate`)
      .set(adminHeaders)
      .send({ reason: 'Resolved' })
      .expect(200);
    await request(app).get('/v1/me').set(cookie).expect(401);
    await request(app)
      .post(`/v1/admin/users/${id}/deactivate`)
      .set(adminHeaders)
      .send({ reason: 'Customer request' })
      .expect(200);
    await request(app).get(`/v1/admin/users/${id}`).set(adminHeaders).expect(200);
    await request(app).get(`/v1/admin/users/${id}`).set(headers).expect(403);
  });
  it('protects admin identities and unknown customers', async () => {
    const admin = await createUser({ type: 'ADMIN' });
    for (const action of ['suspend', 'deactivate'])
      await request(app)
        .post(`/v1/admin/users/${admin.id}/${action}`)
        .set(adminHeaders)
        .send({ reason: 'Attempt' })
        .expect(403);
    await request(app).get(`/v1/admin/users/${uuidv7()}`).set(adminHeaders).expect(404);
  });
  it('changes an email only after proof, consumes the link once and revokes old identities', async () => {
    await db
      .insert(authAccounts)
      .values({ userId: customer.id, provider: 'GOOGLE', providerAccountId: uuidv7() });
    const email = `${uuidv7()}@test.local`;
    const pending = await request(app)
      .patch(`/v1/admin/users/${customer.id}`)
      .set(adminHeaders)
      .send({ email })
      .expect(200);
    expect(pending.body.email).toBe(customer.email);
    expect(pending.body.pendingEmailChange).toBe(email);
    const [job] = await db
      .select()
      .from(notificationJobs)
      .where(
        and(
          eq(notificationJobs.userId, customer.id),
          eq(notificationJobs.type, 'EMAIL_CHANGE_CHALLENGE'),
        ),
      );
    const token = decrypt(String(job!.payload.tokenEncrypted));
    await request(app).post('/v1/auth/email-change/confirm').send({ token }).expect(200);
    await request(app).post('/v1/auth/email-change/confirm').send({ token }).expect(400);
    await request(app).get('/v1/me').set(headers).expect(401);
    const updated = await request(app)
      .get(`/v1/admin/users/${customer.id}`)
      .set(adminHeaders)
      .expect(200);
    expect(updated.body.email).toBe(email);
    expect(
      await db.select().from(authAccounts).where(eq(authAccounts.userId, customer.id)),
    ).toHaveLength(0);
  });
});

describe('remaining check-in and session operations', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-16T09:00:00Z'));
  });
  it('previews, confirms an order atomically, reads history and records returning attendance', async () => {
    const plan = await createPlan();
    const { plans } = await import('../src/db/schema/index.js');
    await db
      .update(plans)
      .set({ durationUnit: 'DAYS', durationValue: 2, dayCountingMode: 'ATTENDANCE_DAYS' })
      .where(eq(plans.id, plan.id));
    const o = await request(app)
      .post('/v1/purchases/checkout')
      .set(headers)
      .set('Idempotency-Key', uuidv7())
      .field('items', JSON.stringify([{ planId: plan.id }]))
      .attach('file', png, { filename: 'r.png', contentType: 'image/png' })
      .expect(201);
    const p = o.body.purchases[0];
    const preview = await request(app)
      .get(`/v1/admin/check-in/${p.id}`)
      .set(adminHeaders)
      .expect(200);
    expect(preview.body.eligibility.canActivate).toBe(true);
    await confirm(p, 1).expect(409);
    await confirm(p, o.body.totalAmountKobo, uuidv7(), { reviewedReceiptId: uuidv7() }).expect(409);
    const key = uuidv7();
    const activation = await confirm(p, o.body.totalAmountKobo, key).expect(201);
    const replay = await confirm(p, o.body.totalAmountKobo, key).expect(201);
    expect(replay.body).toEqual(activation.body);
    const id = activation.body.session.id;
    const detail = await request(app).get(`/v1/admin/sessions/${id}`).set(adminHeaders).expect(200);
    expect(detail.body.checkIns).toHaveLength(1);
    await request(app)
      .get('/v1/admin/check-ins/today')
      .set(adminHeaders)
      .query({ userId: customer.id })
      .expect(200);
    vi.setSystemTime(new Date('2026-10-17T09:00:00Z'));
    const returning = await request(app)
      .post(`/v1/admin/sessions/${id}/check-in`)
      .set(adminHeaders)
      .set('Idempotency-Key', uuidv7())
      .expect(200);
    expect(returning.body.created).toBe(true);
    expect(returning.body.session.progress.daysUsed).toBe(2);
    const again = await request(app)
      .post(`/v1/admin/sessions/${id}/check-in`)
      .set(adminHeaders)
      .set('Idempotency-Key', uuidv7())
      .expect(200);
    expect(again.body.created).toBe(false);
    vi.setSystemTime(new Date('2026-10-17T19:00:00Z'));
    await cron().expect(200);
    const past = await request(app)
      .get('/v1/admin/sessions')
      .set(adminHeaders)
      .query({ userId: customer.id, status: 'EXPIRED' })
      .expect(200);
    expect(past.body.items.map((s: any) => s.id)).toContain(id);
    const mine = await request(app)
      .get('/v1/me/sessions')
      .set(headers)
      .query({ status: 'EXPIRED', limit: 1 })
      .expect(200);
    expect(mine.body.items).toHaveLength(1);
    await request(app).get(`/v1/admin/sessions/${id}`).set(headers).expect(403);
  });
  it('preserves multi-item payment amounts and blocks bank-reference reuse across orders', async () => {
    const a = await order(2),
      b = await order();
    const ref = `BANK-${uuidv7()}`;
    const one = a.body.purchases[0],
      two = b.body.purchases[0];
    const approve = (p: any) =>
      request(app)
        .post(`/v1/admin/purchases/${p.id}/verify`)
        .set(adminHeaders)
        .set('Idempotency-Key', uuidv7())
        .send({ reviewedReceiptId: p.latestReceipt.id, verifiedPaymentReference: ref });
    const approved = await approve(one).expect(200);
    expect(approved.body.review.verifiedAmountKobo).toBe(one.expectedAmountKobo);
    await approve(two).expect(409);
    await confirm(two, b.body.totalAmountKobo, uuidv7(), { verifiedPaymentReference: ref }).expect(
      409,
    );
  });
  it('does not commit verification when opening-hour activation fails', async () => {
    const o = await order();
    const p = o.body.purchases[0];
    vi.setSystemTime(new Date('2026-10-18T09:00:00Z'));
    await confirm(p, o.body.totalAmountKobo).expect(409);
    const [row] = await db.select().from(purchaseSessions).where(eq(purchaseSessions.id, p.id));
    expect(row!.status).toBe('PENDING_VERIFICATION');
  });
});

describe('scheduled maintenance and notification retries', () => {
  it('defers delivery without credentials without consuming attempts', async () => {
    const result = await cron().expect(200);
    expect(result.body.notificationsDeferred).toBe(true);
  });
  it('delivers one invitation across overlapping cron requests and retries failures', async () => {
    env.PLUNK_API_KEY = 'sk_test_local';
    const send = vi
      .spyOn(PlunkSender.prototype, 'send')
      .mockResolvedValue({ providerId: 'local-message', alreadyAccepted: false });
    const id = uuidv7();
    await db.insert(notificationJobs).values({
      type: 'ACCOUNT_INVITATION',
      userId: customer.id,
      toEmail: customer.email,
      eventKey: id,
    });
    await Promise.all([cron().expect(200), cron().expect(200)]);
    expect(send.mock.calls.filter((c) => c[1] === id)).toHaveLength(1);
    const [sent] = await db
      .select()
      .from(notificationJobs)
      .where(eq(notificationJobs.eventKey, id));
    expect(sent!.status).toBe('SENT');
    const next = uuidv7();
    await db.insert(notificationJobs).values({
      type: 'ACCOUNT_INVITATION',
      userId: customer.id,
      toEmail: customer.email,
      eventKey: next,
    });
    send.mockRejectedValueOnce(new MailError('MAIL_PROVIDER_UNAVAILABLE', true));
    await cron().expect(200);
    const [retry] = await db
      .select()
      .from(notificationJobs)
      .where(eq(notificationJobs.eventKey, next));
    expect(retry!.status).toBe('PENDING');
    expect(retry!.attemptCount).toBe(1);
    await db
      .update(notificationJobs)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(notificationJobs.id, retry!.id));
    await cron().expect(200);
    const [done] = await db
      .select()
      .from(notificationJobs)
      .where(eq(notificationJobs.id, retry!.id));
    expect(done!.status).toBe('SENT');
  });
});
