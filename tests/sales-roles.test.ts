import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { env } from '../src/config/env.js';
import { config, invalidateRuntimeConfig } from '../src/config/index.js';
import { closeDb, getDb } from '../src/db/client.js';
import { adminActions, appSettings, deskSales, purchaseSessions } from '../src/db/schema/index.js';
import { createPlan, createPurchase, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
let staff: Awaited<ReturnType<typeof createUser>>;
let staffHeaders: Record<string, string>;
let customer: Awaited<ReturnType<typeof createUser>>;

beforeEach(async () => {
  staff = await createUser({ type: 'ADMIN', name: 'Desk Staff' });
  staffHeaders = await loginHeaders(staff.id);
  customer = await createUser();
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(closeDb);

describe('desk sales', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-16T09:00:00Z')); // Friday 10:00 WAT, open
  });
  /** The body megatrons-admin-app's createDeskSale sends. */
  function sell(body: Record<string, unknown>, key = uuidv7(), headers = staffHeaders) {
    return request(app)
      .post('/v1/admin/sales')
      .set(headers)
      .set('Idempotency-Key', key)
      .send({ userId: customer.id, checkIn: false, ...body });
  }
  const purchasesOf = (userId: string) =>
    db.select().from(purchaseSessions).where(eq(purchaseSessions.userId, userId));

  it('sells for cash with change, records the seller, and waits for check-in', async () => {
    const plan = await createPlan();
    const res = await sell({
      planId: plan.id,
      paymentMethod: 'CASH',
      amountReceivedKobo: 150_000,
    }).expect(201);
    expect(res.body.sale).toMatchObject({
      paymentMethod: 'CASH',
      amountReceivedKobo: 150_000,
      changeGivenKobo: 50_000,
      transactionReference: null,
      soldBy: { id: staff.id, name: 'Desk Staff' },
    });
    expect(res.body.purchase).toMatchObject({
      status: 'VERIFIED',
      expectedAmountKobo: 100_000,
      customer: { id: customer.id },
      review: { reviewedBy: { id: staff.id }, verifiedAmountKobo: 100_000 },
      deskSale: { id: res.body.sale.id, soldBy: { id: staff.id } },
    });
    expect(res.body.session).toBeNull();
    const pending = await request(app)
      .get('/v1/admin/sessions/pending')
      .set(staffHeaders)
      .expect(200);
    expect(pending.body.items.map((i: any) => i.purchaseId)).toContain(res.body.purchase.id);
    const detail = await request(app)
      .get(`/v1/admin/purchases/${res.body.purchase.id}`)
      .set(staffHeaders)
      .expect(200);
    expect(detail.body.deskSale).toMatchObject({ paymentMethod: 'CASH', changeGivenKobo: 50_000 });
    const audit = await db
      .select()
      .from(adminActions)
      .where(
        and(
          eq(adminActions.action, 'DESK_SALE_RECORDED'),
          eq(adminActions.targetId, res.body.purchase.id),
        ),
      );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.adminId).toBe(staff.id);
  });

  it('starts the pass and records today’s visit when checkIn is true', async () => {
    const plan = await createPlan();
    const res = await sell({
      planId: plan.id,
      paymentMethod: 'POS',
      amountReceivedKobo: 100_000,
      transactionReference: 'POS-778812',
      checkIn: true,
    }).expect(201);
    expect(res.body.session).toMatchObject({
      status: 'ACTIVE',
      customer: { id: customer.id },
      expiresAt: '2026-10-16T13:00:00.000Z',
      authorizedBy: 'Desk Staff',
    });
    expect(res.body.checkIn).toMatchObject({ businessDate: '2026-10-16' });
    const today = await request(app).get('/v1/admin/check-ins/today').set(staffHeaders).expect(200);
    const visit = today.body.items.find((i: any) => i.usageSessionId === res.body.session.id);
    expect(visit).toMatchObject({ checkedInBy: { id: staff.id }, sessionStatus: 'ACTIVE' });
  });

  it('sells nothing when check-in is refused', async () => {
    vi.setSystemTime(new Date('2026-10-18T10:00:00Z')); // Sunday, closed
    const plan = await createPlan();
    await sell({
      planId: plan.id,
      paymentMethod: 'CASH',
      amountReceivedKobo: 100_000,
      checkIn: true,
    }).expect(409);
    expect(await purchasesOf(customer.id)).toHaveLength(0);
  });

  it('checks amounts and requires a reference for transfer and POS', async () => {
    const plan = await createPlan();
    const short = await sell({
      planId: plan.id,
      paymentMethod: 'CASH',
      amountReceivedKobo: 99_999,
    }).expect(409);
    expect(short.body).toMatchObject({
      code: 'PAYMENT_AMOUNT_MISMATCH',
      details: { dueKobo: 100_000 },
    });
    await sell({ planId: plan.id, paymentMethod: 'POS', amountReceivedKobo: 150_000 }).expect(422);
    const missing = await sell({
      planId: plan.id,
      paymentMethod: 'TRANSFER',
      amountReceivedKobo: 100_000,
    }).expect(422);
    expect(Object.keys(missing.body.fieldErrors)).toContain('body.transactionReference');
    await sell({
      planId: plan.id,
      paymentMethod: 'TRANSFER',
      amountReceivedKobo: 120_000,
      transactionReference: 'NIP-0001',
    }).expect(409);
    expect(await purchasesOf(customer.id)).toHaveLength(0);
  });

  describe('with two active bank accounts', () => {
    const saved = structuredClone(config.paymentDestinations);
    beforeEach(async () => {
      // The desk records the first active account; the online order below paid into `primary`.
      await request(app)
        .patch('/v1/admin/config')
        .set(staffHeaders)
        .send({
          paymentDestinations: [
            {
              id: 'second',
              bankName: 'B',
              accountName: 'Megatron',
              accountNumber: '1',
              active: true,
            },
            ...saved,
          ],
        })
        .expect(200);
    });
    afterEach(async () => {
      await db.delete(appSettings);
      config.paymentDestinations = structuredClone(saved);
      invalidateRuntimeConfig();
    });
    const verifyOnline = async (reference: string) => {
      const { purchase } = await createPurchase(customer.id);
      return request(app)
        .post(`/v1/admin/purchases/${purchase.id}/verify`)
        .set(staffHeaders)
        .set('Idempotency-Key', uuidv7())
        .send({ verifiedPaymentReference: reference });
    };

    it('refuses a desk transfer whose reference paid an online order into another account', async () => {
      const reference = `NIP-${uuidv7()}`;
      expect((await verifyOnline(reference)).status).toBe(200);
      const plan = await createPlan();
      const res = await sell({
        userId: (await createUser()).id,
        planId: plan.id,
        paymentMethod: 'TRANSFER',
        amountReceivedKobo: 100_000,
        transactionReference: reference,
      }).expect(409);
      expect(res.body.code).toBe('PAYMENT_ALREADY_USED');
    });

    it('refuses to verify an online order with a reference a desk transfer already used', async () => {
      const reference = `NIP-${uuidv7()}`;
      const plan = await createPlan();
      const sold = await sell({
        userId: (await createUser()).id,
        planId: plan.id,
        paymentMethod: 'TRANSFER',
        amountReceivedKobo: 100_000,
        transactionReference: reference,
      }).expect(201);
      expect(sold.body.purchase.review.verifiedPaymentDestinationId).toBe('second');
      const res = await verifyOnline(reference);
      expect([res.status, res.body.code]).toEqual([409, 'PAYMENT_ALREADY_USED']);
    });
  });

  it('uses a transfer or POS reference for one order only', async () => {
    const plan = await createPlan();
    const reference = `NIP-${uuidv7()}`;
    const first = await sell({
      planId: plan.id,
      paymentMethod: 'TRANSFER',
      amountReceivedKobo: 100_000,
      transactionReference: reference,
    }).expect(201);
    expect(first.body.purchase.review).toMatchObject({
      verifiedPaymentReference: reference,
      verifiedPaymentDestinationId: config.paymentDestinations.find((d) => d.active)!.id,
    });
    const other = await createUser();
    const again = await sell({
      userId: other.id,
      planId: plan.id,
      paymentMethod: 'TRANSFER',
      amountReceivedKobo: 100_000,
      transactionReference: reference,
    }).expect(409);
    expect(again.body.code).toBe('PAYMENT_ALREADY_USED');
    const pos = `POS-${uuidv7()}`;
    const body = {
      planId: plan.id,
      paymentMethod: 'POS',
      amountReceivedKobo: 100_000,
      transactionReference: pos,
    };
    await sell(body).expect(201);
    await sell({ ...body, userId: other.id }).expect(409);
  });

  it('replays a retried sale and requires an Idempotency-Key', async () => {
    const plan = await createPlan();
    const key = uuidv7();
    const body = { planId: plan.id, paymentMethod: 'CASH', amountReceivedKobo: 100_000 };
    const first = await sell(body, key).expect(201);
    const retry = await sell(body, key).expect(201);
    expect(retry.body.sale.id).toBe(first.body.sale.id);
    expect(await db.select().from(deskSales).where(eq(deskSales.soldBy, staff.id))).toHaveLength(1);
    await request(app)
      .post('/v1/admin/sales')
      .set(staffHeaders)
      .send({ userId: customer.id, ...body })
      .expect(422);
  });

  it('is staff only and refuses inactive customers', async () => {
    const plan = await createPlan();
    const body = { planId: plan.id, paymentMethod: 'CASH', amountReceivedKobo: 100_000 };
    await sell(body, uuidv7(), await loginHeaders(customer.id)).expect(403);
    const suspended = await createUser({ status: 'SUSPENDED' });
    const res = await sell({ ...body, userId: suspended.id }).expect(403);
    expect(res.body.code).toBe('ACCOUNT_INACTIVE');
  });
});

describe('staff role', () => {
  const setRole = (id: string, body: object, headers = staffHeaders) =>
    request(app).post(`/v1/admin/users/${id}/role`).set(headers).send(body);

  it('makes an existing account staff and removes it again, with a reason', async () => {
    const promoted = await setRole(customer.id, {
      role: 'ADMIN',
      reason: 'New front desk hire',
    }).expect(200);
    expect(promoted.body).toMatchObject({ id: customer.id, role: 'ADMIN' });
    const theirHeaders = await loginHeaders(customer.id);
    await request(app).get('/v1/admin/config').set(theirHeaders).expect(200);
    const [audit] = await db
      .select()
      .from(adminActions)
      .where(
        and(eq(adminActions.action, 'USER_MADE_STAFF'), eq(adminActions.targetId, customer.id)),
      );
    expect(audit).toMatchObject({ adminId: staff.id, reason: 'New front desk hire' });
    const removed = await setRole(customer.id, { role: 'USER', reason: 'Left the team' }).expect(
      200,
    );
    expect(removed.body.role).toBe('USER');
    await request(app).get('/v1/admin/config').set(theirHeaders).expect(403);
  });

  it('requires a reason and refuses self changes, inactive accounts and the bootstrap admin', async () => {
    await setRole(customer.id, { role: 'ADMIN' }).expect(422);
    await setRole(staff.id, { role: 'USER', reason: 'Stepping down' }).expect(403);
    const suspended = await createUser({ status: 'SUSPENDED' });
    await setRole(suspended.id, { role: 'ADMIN', reason: 'Promote' }).expect(409);
    const owner = await createUser({ type: 'ADMIN' });
    env.BOOTSTRAP_ADMIN_EMAIL = owner.email;
    try {
      await setRole(owner.id, { role: 'USER', reason: 'Remove owner' }).expect(403);
    } finally {
      env.BOOTSTRAP_ADMIN_EMAIL = undefined;
    }
    await setRole(
      staff.id,
      { role: 'USER', reason: 'Nope' },
      await loginHeaders(customer.id),
    ).expect(403);
  });
});
