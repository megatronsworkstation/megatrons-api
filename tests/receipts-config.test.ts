import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { config, invalidateRuntimeConfig } from '../src/config/index.js';
import { closeDb, getDb } from '../src/db/client.js';
import {
  adminActions,
  appSettings,
  checkIns,
  plans,
  purchaseSessions,
  usageSessions,
} from '../src/db/schema/index.js';
import { receiptStorage } from '../src/lib/storage.js';
import { hoursFor } from '../src/lib/time.js';
import { createPlan, createPurchase, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=',
  'base64',
);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const pdf = Buffer.from('%PDF-1.4\n%\n');
const gif = Buffer.from('GIF89a\x01\x00\x01\x00');
const savedSettings = structuredClone({
  schedule: config.schedule,
  paymentDestinations: config.paymentDestinations,
  lateHourlyPolicy: config.lateHourlyPolicy,
  support: config.support,
});

let customer: Awaited<ReturnType<typeof createUser>>;
let headers: Record<string, string>;
let adminHeaders: Record<string, string>;

beforeEach(async () => {
  customer = await createUser();
  headers = await loginHeaders(customer.id);
  adminHeaders = await loginHeaders((await createUser({ type: 'ADMIN' })).id);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  // Other test files share the database: leave settings as megatron.config.ts has them.
  await db.delete(appSettings);
  Object.assign(config, structuredClone(savedSettings));
  invalidateRuntimeConfig();
});
afterAll(closeDb);

describe('customer app checkout form', () => {
  /** The exact form CartDrawer in megatrons-app sends. */
  function cartCheckout(
    items: unknown,
    file: { field?: string; data?: Buffer; type?: string; name?: string } = {},
    reference?: string,
  ) {
    const req = request(app)
      .post('/v1/purchases/checkout')
      .set(headers)
      .set('Idempotency-Key', uuidv7());
    req.attach(file.field ?? 'receipt', file.data ?? png, {
      filename: file.name ?? 'receipt.png',
      contentType: file.type ?? 'image/png',
    });
    req.field('items', JSON.stringify(items));
    if (reference) req.field('paymentReference', reference);
    return req;
  }

  it('accepts `receipt`, `items` and the app’s payment reference, and stores the bytes', async () => {
    const put = vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
    const plan = await createPlan();
    const reference = `MGT-${uuidv7().slice(-6).toUpperCase()}`;
    const res = await cartCheckout([{ planId: plan.id, quantity: 2 }], {}, reference).expect(201);
    expect(res.body).toMatchObject({ paymentReference: reference, totalAmountKobo: 200_000 });
    expect(res.body.purchases).toHaveLength(2);
    expect(put).toHaveBeenCalledTimes(1);
    const [key, bytes, type] = put.mock.calls[0]!;
    expect(key).toMatch(/^receipts\//);
    expect(bytes).toEqual(png);
    expect(type).toBe('image/png');
    const mine = await request(app).get('/v1/me/purchases').set(headers).expect(200);
    expect(mine.body.items[0]).toMatchObject({
      paymentReference: reference,
      usageSessionId: null,
      sessionStatus: null,
      status: 'PENDING_VERIFICATION',
    });
  });

  it.each([
    ['JPEG declared as image/jpeg', jpeg, 'image/jpeg', 201],
    ['JPEG declared as image/jpg', jpeg, 'image/jpg', 201],
    ['PDF', pdf, 'application/pdf', 201],
    ['PNG bytes declared as JPEG', png, 'image/jpeg', 422],
    ['JPEG bytes declared as PNG', jpeg, 'image/png', 422],
    ['GIF', gif, 'image/gif', 422],
    ['GIF declared as PNG', gif, 'image/png', 422],
  ])('checks content and declared type: %s', async (_label, data, type, status) => {
    vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
    const plan = await createPlan();
    await cartCheckout([{ planId: plan.id }], { data, type }).expect(status);
  });

  it('rejects a missing file and two files', async () => {
    const plan = await createPlan();
    await request(app)
      .post('/v1/purchases/checkout')
      .set(headers)
      .set('Idempotency-Key', uuidv7())
      .field('items', JSON.stringify([{ planId: plan.id }]))
      .expect(422);
    await request(app)
      .post('/v1/purchases/checkout')
      .set(headers)
      .set('Idempotency-Key', uuidv7())
      .attach('receipt', png, { filename: 'a.png', contentType: 'image/png' })
      .attach('file', png, { filename: 'b.png', contentType: 'image/png' })
      .field('items', JSON.stringify([{ planId: plan.id }]))
      .expect(422);
  });

  it('accepts `receipt` on receipt replacement too', async () => {
    vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
    const plan = await createPlan();
    const started = await request(app)
      .post('/v1/purchases')
      .set(headers)
      .set('Idempotency-Key', uuidv7())
      .send({ planId: plan.id })
      .expect(201);
    const uploaded = await request(app)
      .post(`/v1/purchases/${started.body.id}/receipts`)
      .set(headers)
      .set('Idempotency-Key', uuidv7())
      .attach('receipt', jpeg, { filename: 'r.jpg', contentType: 'image/jpeg' })
      .expect(201);
    expect(uploaded.body).toMatchObject({
      status: 'PENDING_VERIFICATION',
      latestReceipt: { contentType: 'image/jpeg', version: 1 },
    });
  });

  it('never returns a placeholder receipt image to staff', async () => {
    vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
    const plan = await createPlan();
    await cartCheckout([{ planId: plan.id }]).expect(201);
    const list = await request(app)
      .get('/v1/admin/purchases')
      .set(adminHeaders)
      .query({ userId: customer.id })
      .expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).not.toHaveProperty('receiptImageUrl');
    expect(JSON.stringify(list.body)).not.toContain('placehold.co');
  });
});

describe('business settings', () => {
  const weekly = {
    mon: { open: '09:00', close: '20:00' },
    tue: { open: '09:00', close: '20:00' },
    wed: { open: '09:00', close: '20:00' },
    thu: { open: '09:00', close: '20:00' },
    fri: { open: '09:00', close: '20:00' },
    sat: { open: '09:00', close: '20:00' },
    sun: 'closed',
  };
  const patch = (body: object) =>
    request(app).patch('/v1/admin/config').set(adminHeaders).send(body);
  const withOverrides = (overrides: unknown[]) => patch({ schedule: { weekly, overrides } });

  it('rejects any day counting other than attendance days', async () => {
    const res = await patch({ dayCountingMode: 'CALENDAR_DAYS' }).expect(422);
    expect(Object.keys(res.body.fieldErrors)).toContain('body.dayCountingMode');
    await patch({ dayCountingMode: 'ATTENDANCE_DAYS' }).expect(200);
  });

  it('treats `closed: false` with hours as an open day', async () => {
    // 2026-11-01 is a Sunday, closed in the weekly schedule.
    const res = await withOverrides([
      { date: '2026-11-01', closed: false, open: '10:00', close: '14:00', note: 'Open day' },
      { date: '2026-11-02', closed: true },
    ]).expect(200);
    expect(res.body.schedule.overrides).toEqual([
      { date: '2026-11-01', open: '10:00', close: '14:00', note: 'Open day' },
      { date: '2026-11-02', closed: true },
    ]);
    expect(hoursFor('2026-11-01', config.schedule)).toMatchObject({
      opensAt: new Date('2026-11-01T09:00:00Z'),
      closesAt: new Date('2026-11-01T13:00:00Z'),
    });
    expect(hoursFor('2026-11-02', config.schedule)).toBeNull();
    const [row] = await db.select().from(appSettings);
    expect(row).toMatchObject({ dayCountingMode: 'ATTENDANCE_DAYS' });
    expect(row!.schedule!.overrides).toEqual(res.body.schedule.overrides);
    const audit = await db
      .select()
      .from(adminActions)
      .where(and(eq(adminActions.action, 'CONFIG_UPDATED'), eq(adminActions.targetId, 'current')));
    expect(audit.length).toBeGreaterThan(0);
  });

  it.each([
    ['an impossible date', [{ date: '2026-02-30', closed: true }], 'schedule.overrides.0.date'],
    ['a malformed date', [{ date: '26-1-5', closed: true }], 'schedule.overrides.0.date'],
    [
      'close before open',
      [{ date: '2026-11-03', open: '15:00', close: '09:00' }],
      'schedule.overrides.0.close',
    ],
    [
      'open equal to close',
      [{ date: '2026-11-03', open: '09:00', close: '09:00' }],
      'schedule.overrides.0.close',
    ],
    [
      'an open day without hours',
      [{ date: '2026-11-03', closed: false }],
      'schedule.overrides.0.open',
    ],
    [
      'a duplicate date',
      [
        { date: '2026-11-03', closed: true },
        { date: '2026-11-03', open: '09:00', close: '12:00' },
      ],
      'schedule.overrides.1.date',
    ],
  ])('rejects %s', async (_label, overrides, field) => {
    const res = await withOverrides(overrides).expect(422);
    expect(Object.keys(res.body.fieldErrors)).toContain(`body.${field}`);
  });

  it('keeps the note optional and rejects a destination list with none active', async () => {
    await withOverrides([{ date: '2026-11-03', closed: true }]).expect(200);
    await patch({
      paymentDestinations: config.paymentDestinations.map((d) => ({ ...d, active: false })),
    }).expect(422);
  });

  it('normalizes a stored legacy row and never reads its day counting mode', async () => {
    await db.delete(appSettings);
    await db.insert(appSettings).values({
      id: 'current',
      dayCountingMode: 'CALENDAR_DAYS',
      schedule: {
        weekly: weekly as any,
        overrides: [{ date: '2026-11-01', closed: false, open: '10:00', close: '14:00' } as any],
      },
    });
    invalidateRuntimeConfig();
    const res = await request(app).get('/v1/admin/config').set(adminHeaders).expect(200);
    expect(res.body.dayCountingMode).toBe('ATTENDANCE_DAYS');
    expect(res.body.schedule.overrides).toEqual([
      { date: '2026-11-01', open: '10:00', close: '14:00' },
    ]);
    expect(hoursFor('2026-11-01', config.schedule)).not.toBeNull();
  });

  it('keeps the valid parts of a stored row saved before validation existed', async () => {
    await db.delete(appSettings);
    const bank = {
      id: 'saved-bank',
      bankName: 'Saved Bank',
      accountName: 'Megatron',
      accountNumber: '1234567890',
      active: true,
    };
    await db.insert(appSettings).values({
      id: 'current',
      paymentDestinations: [bank],
      schedule: {
        weekly: { ...weekly, sat: { open: '10:00', close: '16:00' } } as any,
        overrides: [
          { date: '2026-11-03', closed: false } as any, // open day without hours
          { date: '2026-02-30', closed: true } as any, // not a date
          { date: '2026-11-04', closed: true },
          { date: '2026-11-04', open: '09:00', close: '12:00' }, // duplicate
        ],
      },
    });
    invalidateRuntimeConfig();
    const res = await request(app).get('/v1/admin/config').set(adminHeaders).expect(200);
    expect(res.body.paymentDestinations).toEqual([bank]);
    expect(res.body.schedule.weekly.sat).toEqual({ open: '10:00', close: '16:00' });
    expect(res.body.schedule.overrides).toEqual([{ date: '2026-11-04', closed: true }]);
    // A later edit of one section is not blocked by what was dropped.
    await patch({ support: { email: 'help@megatron.test' } }).expect(200);
  });
});

describe('days a customer comes in', () => {
  it('rejects CONSECUTIVE_DAYS on new and updated plans', async () => {
    const body = {
      title: `Week ${uuidv7()}`,
      type: 'BASIC',
      priceKobo: 500_000,
      durationValue: 5,
      durationUnit: 'DAYS',
    };
    await request(app)
      .post('/v1/admin/plans')
      .set(adminHeaders)
      .send({ ...body, dayCountingMode: 'CONSECUTIVE_DAYS' })
      .expect(422);
    const created = await request(app)
      .post('/v1/admin/plans')
      .set(adminHeaders)
      .send({ ...body, dayCountingMode: 'ATTENDANCE_DAYS' })
      .expect(201);
    await request(app)
      .patch(`/v1/admin/plans/${created.body.id}`)
      .set(adminHeaders)
      .send({ dayCountingMode: 'CONSECUTIVE_DAYS' })
      .expect(422);
  });

  it('still reads an old CONSECUTIVE_DAYS plan and moves it over when edited', async () => {
    const plan = await createPlan();
    await db
      .update(plans)
      .set({ durationUnit: 'DAYS', durationValue: 5, dayCountingMode: 'CONSECUTIVE_DAYS' })
      .where(eq(plans.id, plan.id));
    const read = await request(app).get(`/v1/admin/plans/${plan.id}`).set(adminHeaders).expect(200);
    expect(read.body.dayCountingMode).toBe('CONSECUTIVE_DAYS');
    const edited = await request(app)
      .patch(`/v1/admin/plans/${plan.id}`)
      .set(adminHeaders)
      .send({ priceKobo: 600_000 })
      .expect(200);
    expect(edited.body).toMatchObject({ priceKobo: 600_000, dayCountingMode: 'ATTENDANCE_DAYS' });
  });

  it('counts only visits for an old CONSECUTIVE_DAYS session, with gaps between them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-16T09:00:00Z')); // Friday, open
    const { purchase } = await createPurchase(customer.id);
    await db
      .update(purchaseSessions)
      .set({
        status: 'VERIFIED',
        planSnapshot: {
          ...purchase.planSnapshot,
          durationUnit: 'DAYS',
          durationValue: 3,
          dayCountingMode: 'CONSECUTIVE_DAYS',
        },
      })
      .where(eq(purchaseSessions.id, purchase.id));
    const checkIn = () =>
      request(app)
        .post('/v1/admin/sessions/check-in')
        .set(adminHeaders)
        .send({ purchaseId: purchase.id });
    await checkIn().expect(200);
    vi.setSystemTime(new Date('2026-10-20T09:00:00Z')); // Tuesday, after a gap
    const second = await checkIn().expect(200);
    expect(second.body.session).toMatchObject({ daysUsed: 2, expiresAt: null, status: 'ACTIVE' });
    const active = await request(app).get('/v1/me/sessions/active').set(headers).expect(200);
    expect(active.body.session.progress).toMatchObject({
      kind: 'ATTENDANCE_DAYS',
      daysUsed: 2,
      daysRemaining: 1,
    });
    expect(active.body.session.todayClosingAt).toBe('2026-10-20T19:00:00.000Z');
    const [s] = await db
      .select()
      .from(usageSessions)
      .where(eq(usageSessions.purchaseSessionId, purchase.id));
    const visits = await db.select().from(checkIns).where(eq(checkIns.usageSessionId, s!.id));
    expect(visits.map((v) => v.businessDate).sort()).toEqual(['2026-10-16', '2026-10-20']);
  });
});
