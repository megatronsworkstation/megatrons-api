import { receiptStorage } from '../src/lib/storage.js';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { config } from '../src/config/index.js';
import { closeDb, getDb } from '../src/db/client.js';
import {
  checkIns,
  plans,
  purchaseReceipts,
  purchaseSessions,
  usageSessions,
  users,
} from '../src/db/schema/index.js';
import { createPlan, createPurchase, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=',
  'base64',
);
let customer: Awaited<ReturnType<typeof createUser>>;
let admin: Awaited<ReturnType<typeof createUser>>;
let headers: Record<string, string>;
let adminHeaders: Record<string, string>;

beforeEach(async () => {
  vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
  customer = await createUser();
  admin = await createUser({ type: 'ADMIN' });
  headers = await loginHeaders(customer.id);
  adminHeaders = await loginHeaders(admin.id);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(closeDb);

function start(planId: string, key = uuidv7()) {
  return request(app)
    .post('/v1/purchases')
    .set(headers)
    .set('Idempotency-Key', key)
    .send({ planId });
}
function checkout(
  items: unknown,
  key = uuidv7(),
  actorHeaders = headers,
  data = png,
  type = 'image/png',
  reference?: string,
) {
  const req = request(app)
    .post('/v1/purchases/checkout')
    .set(actorHeaders)
    .set('Idempotency-Key', key)
    .field('items', JSON.stringify(items));
  if (reference) req.field('paymentReference', reference);
  return req.attach('file', data, { filename: 'receipt.png', contentType: type });
}
async function order(quantity = 1) {
  const plan = await createPlan();
  return checkout([{ planId: plan.id, quantity }]).expect(201);
}
function review(id: string, receiptId?: string, action = 'verify', key = uuidv7()) {
  return request(app)
    .post(`/v1/admin/purchases/${id}/${action}`)
    .set(adminHeaders)
    .set('Idempotency-Key', key)
    .send({ reviewedReceiptId: receiptId, reason: 'Wrong transfer' });
}

describe('main purchase contract', () => {
  it('uses server prices and freezes the plan snapshot', async () => {
    const plan = await createPlan();
    const res = await request(app)
      .post('/v1/purchases')
      .set(headers)
      .set('Idempotency-Key', uuidv7())
      .send({ planId: plan.id, priceKobo: 1, userId: admin.id })
      .expect(201);
    expect(res.body).toMatchObject({
      expectedAmountKobo: 100_000,
      status: 'AWAITING_RECEIPT',
      plan: { title: plan.title },
    });
    await db.update(plans).set({ priceKobo: 200_000 }).where(eq(plans.id, plan.id));
    const [saved] = await db
      .select()
      .from(purchaseSessions)
      .where(eq(purchaseSessions.id, res.body.id));
    expect(saved).toMatchObject({
      userId: customer.id,
      expectedAmountKobo: 100_000,
      planSnapshot: { priceKobo: 100_000 },
    });
  });

  it('replays concurrent purchase starts and detects changed input', async () => {
    const plan = await createPlan();
    const key = uuidv7();
    const results = await Promise.all([start(plan.id, key), start(plan.id, key)]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(results[0]!.body).toEqual(results[1]!.body);
    const other = await createPlan();
    const conflict = await start(other.id, key).expect(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rejects archived plans and incomplete profiles', async () => {
    const plan = await createPlan();
    await db.update(plans).set({ status: 'ARCHIVED' }).where(eq(plans.id, plan.id));
    await start(plan.id).expect(409);
    const newPlan = await createPlan();
    const incomplete = await createUser({ name: null, phone: null });
    const response = await request(app)
      .post('/v1/purchases')
      .set(await loginHeaders(incomplete.id))
      .set('Idempotency-Key', uuidv7())
      .send({ planId: newPlan.id })
      .expect(422);
    expect(response.body.code).toBe('VALIDATION_ERROR');
  });

  it('creates a multi-item order with one receipt and one payment reference', async () => {
    const response = await order(2);
    expect(response.body.totalAmountKobo).toBe(200_000);
    expect(response.body.purchases).toHaveLength(2);
    const ids = response.body.purchases.map((p: any) => p.id);
    expect(new Set(ids).size).toBe(2);
    expect(new Set(response.body.purchases.map((p: any) => p.latestReceipt.id)).size).toBe(1);
    for (const id of ids) {
      const [row] = await db.select().from(purchaseSessions).where(eq(purchaseSessions.id, id));
      expect(row).toMatchObject({
        userId: customer.id,
        paymentReference: response.body.paymentReference,
        status: 'PENDING_VERIFICATION',
      });
    }
  });

  it('replays checkout and rejects the same key with changed receipt bytes', async () => {
    const plan = await createPlan();
    const key = uuidv7();
    const items = [{ planId: plan.id, quantity: 2 }];
    const first = await checkout(items, key).expect(201);
    const again = await checkout(items, key).expect(201);
    expect(again.body).toEqual(first.body);
    await checkout(items, key, headers, Buffer.concat([png, Buffer.from('changed')])).expect(409);
  });

  it.each([0, -1, 1.5, '2', 101])(
    'rejects invalid checkout quantity %s without writes',
    async (quantity) => {
      const plan = await createPlan();
      await checkout([{ planId: plan.id, quantity }]).expect(422);
      const rows = await db
        .select()
        .from(purchaseSessions)
        .where(eq(purchaseSessions.userId, customer.id));
      expect(rows).toHaveLength(0);
    },
  );

  it.each([null, {}, 'items', []])('rejects malformed checkout items %j', async (items) => {
    await checkout(items).expect(422);
  });

  it('rejects a forged content type and oversized receipts', async () => {
    const plan = await createPlan();
    await checkout(
      [{ planId: plan.id }],
      uuidv7(),
      headers,
      Buffer.from('<script>bad</script>'),
      'image/png',
    ).expect(422);
    await checkout(
      [{ planId: plan.id }],
      uuidv7(),
      headers,
      Buffer.alloc(4 * 1024 * 1024 + 1),
      'image/png',
    ).expect(413);
  });

  it('keeps client-supplied payment references separate across customers', async () => {
    const plan = await createPlan();
    const reference = `BANK-${uuidv7()}`;
    const first = await checkout(
      [{ planId: plan.id }],
      uuidv7(),
      headers,
      png,
      'image/png',
      reference,
    ).expect(201);
    const stranger = await createUser();
    const second = await checkout(
      [{ planId: plan.id }],
      uuidv7(),
      await loginHeaders(stranger.id),
      png,
      'image/png',
      reference,
    ).expect(201);
    const p = first.body.purchases[0];
    await review(p.id, p.latestReceipt.id).expect(200);
    const [other] = await db
      .select()
      .from(purchaseSessions)
      .where(eq(purchaseSessions.id, second.body.purchases[0].id));
    expect(other!.status).toBe('PENDING_VERIFICATION');
  });

  it.each(['verify', 'reject'])(
    'guards %s against stale receipts and replays successful reviews',
    async (action) => {
      const response = await order(2);
      const p = response.body.purchases[1];
      await review(p.id, uuidv7(), action).expect(409);
      const key = uuidv7();
      const first = await review(p.id, p.latestReceipt.id, action, key).expect(200);
      expect(first.body.id).toBe(p.id);
      expect(first.body.customer.email).toBe(customer.email);
      expect(first.body.review.reviewedReceiptId).toBe(p.latestReceipt.id);
      const retry = await review(p.id, p.latestReceipt.id, action, key).expect(200);
      expect(retry.body).toEqual(first.body);
      for (const item of response.body.purchases) {
        const [saved] = await db
          .select()
          .from(purchaseSessions)
          .where(eq(purchaseSessions.id, item.id));
        expect(saved).toMatchObject({
          status: action === 'verify' ? 'VERIFIED' : 'REJECTED',
          reviewedBy: admin.id,
        });
      }
    },
  );

  it('isolates receipt replacement, versions it once on retry, and blocks other customers', async () => {
    const plan = await createPlan();
    const created = await start(plan.id).expect(201);
    const id = created.body.id;
    const key = uuidv7();
    const upload = (actor: Record<string, string>, k = key) =>
      request(app)
        .post(`/v1/purchases/${id}/receipts`)
        .set(actor)
        .set('Idempotency-Key', k)
        .attach('file', png, { filename: 'receipt.png', contentType: 'image/png' });
    const first = await upload(headers).expect(201);
    const retry = await upload(headers).expect(201);
    expect(retry.body).toEqual(first.body);
    const stranger = await createUser();
    await upload(await loginHeaders(stranger.id), uuidv7()).expect(404);
    const second = await upload(headers, uuidv7()).expect(201);
    expect(second.body.latestReceipt.version).toBe(2);
    const rows = await db
      .select()
      .from(purchaseReceipts)
      .where(eq(purchaseReceipts.purchaseSessionId, id));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.checksum).toMatch(/^[a-f0-9]{64}$/);
  });

  it('lists separate customer orders even when payment references match', async () => {
    const plan = await createPlan();
    const reference = `BANK-${uuidv7()}`;
    const other = await createUser();
    await checkout(
      [{ planId: plan.id, quantity: 2 }],
      uuidv7(),
      headers,
      png,
      'image/png',
      reference,
    ).expect(201);
    await checkout(
      [{ planId: plan.id }],
      uuidv7(),
      await loginHeaders(other.id),
      png,
      'image/png',
      reference,
    ).expect(201);
    const list = await request(app)
      .get('/v1/admin/purchases')
      .set(adminHeaders)
      .query({ search: reference, limit: 1 })
      .expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.nextCursor).toBeTruthy();
    const next = await request(app)
      .get('/v1/admin/purchases')
      .set(adminHeaders)
      .query({ search: reference, limit: 1, cursor: list.body.nextCursor })
      .expect(200);
    expect(next.body.items).toHaveLength(1);
    const all = [...list.body.items, ...next.body.items];
    expect(new Set(all.map((p) => p.customer.id))).toEqual(new Set([customer.id, other.id]));
    expect(all.map((p) => p.expectedAmountKobo).sort()).toEqual([100_000, 200_000]);
  });

  it('rejects customer access to payment verification', async () => {
    const response = await order();
    const p = response.body.purchases[0];
    await request(app)
      .post(`/v1/admin/purchases/${p.id}/verify`)
      .set(headers)
      .set('Idempotency-Key', uuidv7())
      .send({})
      .expect(403);
  });
});

describe('main session lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-16T09:00:00Z'));
  });
  async function verified() {
    const { purchase } = await createPurchase(customer.id);
    await db
      .update(purchaseSessions)
      .set({ status: 'VERIFIED' })
      .where(eq(purchaseSessions.id, purchase.id));
    return purchase;
  }
  function checkIn(id: string, extra = {}) {
    return request(app)
      .post('/v1/admin/sessions/check-in')
      .set(adminHeaders)
      .send({ purchaseId: id, ...extra });
  }

  it('checks in once concurrently, appears in customer/admin views, and terminates', async () => {
    const p = await verified();
    const responses = await Promise.all([checkIn(p.id), checkIn(p.id)]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(responses[0]!.body.session.id).toBe(responses[1]!.body.session.id);
    const sessionId = responses[0]!.body.session.id;
    const attendance = await db
      .select()
      .from(checkIns)
      .where(eq(checkIns.usageSessionId, sessionId));
    expect(attendance).toHaveLength(1);
    expect(attendance[0]!.checkedInBy).toBe(admin.id);
    const active = await request(app).get('/v1/me/sessions/active').set(headers).expect(200);
    expect(active.body.session).toMatchObject({
      id: sessionId,
      purchaseId: p.id,
      effectiveStatus: 'ACTIVE',
    });
    await request(app).get('/v1/me/sessions').set(headers).expect(200);
    await request(app).get('/v1/admin/sessions/active').set(adminHeaders).expect(200);
    const terminateKey = uuidv7();
    const terminate = (reason: string) =>
      request(app)
        .post(`/v1/admin/sessions/${sessionId}/terminate`)
        .set(adminHeaders)
        .set('Idempotency-Key', terminateKey)
        .send({ reason });
    await terminate('Visit complete').expect(200);
    await terminate('Visit complete').expect(200);
    await terminate('Changed input').expect(409);
    const ended = await request(app).get('/v1/me/sessions/active').set(headers).expect(200);
    expect(ended.body.session).toBeNull();
    const [saved] = await db.select().from(usageSessions).where(eq(usageSessions.id, sessionId));
    expect(saved).toMatchObject({
      status: 'TERMINATED',
      terminatedBy: admin.id,
      terminationReason: 'Visit complete',
    });
  });

  it('rejects unverified purchases, suspended customers and duplicate active plans', async () => {
    const p = await createPurchase(customer.id);
    await checkIn(p.purchase.id).expect(409);
    const ready = await verified();
    await db.update(users).set({ status: 'SUSPENDED' }).where(eq(users.id, customer.id));
    await checkIn(ready.id).expect(403);
    await db.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, customer.id));
    await checkIn(ready.id).expect(200);
    const another = await verified();
    await checkIn(another.id).expect(409);
  });

  it('enforces opening hours and explicit acknowledgement of shortened access', async () => {
    const p = await verified();
    vi.setSystemTime(new Date('2026-10-18T10:00:00Z'));
    await checkIn(p.id).expect(409);
    vi.setSystemTime(new Date('2026-10-16T18:00:00Z'));
    await checkIn(p.id).expect(409);
    const res = await checkIn(p.id, { acknowledgedShortenedMinutes: 60 }).expect(200);
    expect(res.body.session.expiresAt).toBe('2026-10-16T19:00:00.000Z');
  });

  it('accepts a shortened-time acknowledgement made a few minutes earlier', async () => {
    // Staff showed 60 minutes at 18:00Z; the button is pressed at 18:03Z (57 minutes left).
    vi.setSystemTime(new Date('2026-10-16T18:03:00Z'));
    const late = await verified();
    await checkIn(late.id, { acknowledgedShortenedMinutes: 56 }).expect(409);
    await checkIn(late.id, { acknowledgedShortenedMinutes: 63 }).expect(409);
    const res = await checkIn(late.id, { acknowledgedShortenedMinutes: 60 }).expect(200);
    expect(res.body.session).toMatchObject({
      expiresAt: '2026-10-16T19:00:00.000Z',
      shortenedFromMinutes: 240,
    });
  });

  it('rolls back activation when recording attendance fails', async () => {
    const p = await verified();
    await db.execute(
      sql`create function fail_main_attendance() returns trigger language plpgsql as $$ begin raise exception 'attendance failure'; end $$`,
    );
    await db.execute(
      sql`create trigger fail_main_attendance before insert on check_ins for each row execute function fail_main_attendance()`,
    );
    try {
      await checkIn(p.id).expect(500);
      const sessions = await db
        .select()
        .from(usageSessions)
        .where(eq(usageSessions.purchaseSessionId, p.id));
      expect(sessions).toHaveLength(0);
    } finally {
      await db.execute(sql`drop trigger fail_main_attendance on check_ins`);
      await db.execute(sql`drop function fail_main_attendance()`);
    }
    await checkIn(p.id).expect(200);
  });

  it('consumes one attendance day per WAT date and closes the final day', async () => {
    const p = await verified();
    await db
      .update(purchaseSessions)
      .set({
        planSnapshot: {
          ...p.planSnapshot,
          durationUnit: 'DAYS',
          durationValue: 2,
          dayCountingMode: 'ATTENDANCE_DAYS',
        },
      })
      .where(eq(purchaseSessions.id, p.id));
    const first = await checkIn(p.id).expect(200);
    expect(first.body.session).toMatchObject({ daysUsed: 1, expiresAt: null });
    const retry = await checkIn(p.id).expect(200);
    expect(retry.body.session.daysUsed).toBe(1);
    vi.setSystemTime(new Date('2026-10-17T09:00:00Z'));
    const final = await checkIn(p.id).expect(200);
    expect(final.body.session).toMatchObject({
      daysUsed: 2,
      expiresAt: '2026-10-17T19:00:00.000Z',
    });
    vi.setSystemTime(new Date('2026-10-19T09:00:00Z'));
    await checkIn(p.id).expect(409);
  });

  it('uses the WAT date after UTC midnight boundary and expires at the exclusive deadline', async () => {
    const p = await verified();
    await checkIn(p.id).expect(200);
    const [s] = await db
      .select()
      .from(usageSessions)
      .where(eq(usageSessions.purchaseSessionId, p.id));
    vi.setSystemTime(s!.expiresAt!);
    const active = await request(app).get('/v1/me/sessions/active').set(headers).expect(200);
    expect(active.body.session.effectiveStatus).toBe('EXPIRED');
    vi.setSystemTime(new Date('2026-10-16T23:30:00Z'));
    const rows = await db.select().from(checkIns).where(eq(checkIns.usageSessionId, s!.id));
    await db
      .update(checkIns)
      .set({ businessDate: '2026-10-17' })
      .where(eq(checkIns.id, rows[0]!.id));
    const today = await request(app).get('/v1/me/sessions/active').set(headers).expect(200);
    expect(today.body.todayCheckIn.businessDate).toBe('2026-10-17');
  });
});
