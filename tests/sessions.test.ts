import { and, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { config } from '../src/config/index.js';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { adminActions, adminEvents, checkIns, notificationJobs, plans, purchaseReceipts, purchaseSessions, requestKeys, usageSessions, users, vouchers } from '../src/db/schema/index.js';
import { encrypt, generateVoucherCode, voucherCodeHash } from '../src/lib/crypto.js';
import * as events from '../src/modules/admin/events.js';
import type { PlanSnapshot } from '../src/types/snapshots.js';
import { createPurchaseWithVoucher, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const originalOverrides = config.schedule.overrides;
const originalPolicy = config.lateHourlyPolicy;
const originalDestinations = config.paymentDestinations;
let adminId: string;
let adminHeaders: Record<string, string>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-02T09:00:00Z')); // Friday 10:00 WAT
  const admin = await createUser({ type: 'ADMIN' });
  adminId = admin.id;
  adminHeaders = await loginHeaders(admin.id);
});
afterEach(() => {
  config.schedule.overrides = originalOverrides;
  config.lateHourlyPolicy = originalPolicy;
  config.paymentDestinations = originalDestinations;
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(closeDb);

async function ready(options: { userId?: string; durationValue?: number; durationUnit?: 'HOURS' | 'DAYS' } = {}) {
  const userId = options.userId ?? (await createUser()).id;
  const base = await createPurchaseWithVoucher(userId);
  const durationUnit = options.durationUnit ?? 'HOURS';
  const durationValue = options.durationValue ?? 4;
  const snapshot: PlanSnapshot = { ...base.snapshot, durationValue, durationUnit,
    dayCountingMode: durationUnit === 'DAYS' && durationValue > 1 ? 'ATTENDANCE_DAYS' : null };
  const [receipt] = await db.insert(purchaseReceipts).values({ purchaseSessionId: base.purchase.id, version: 1,
    storageKey: `session-test/${uuidv7()}`, originalFilename: 'receipt.png', detectedContentType: 'image/png',
    sizeBytes: 100, checksum: uuidv7(), uploadedBy: userId, uploadedAt: new Date() }).returning();
  await db.update(purchaseSessions).set({ planSnapshot: snapshot, latestReceiptId: receipt!.id, submittedAt: new Date() })
    .where(eq(purchaseSessions.id, base.purchase.id));
  const code = generateVoucherCode();
  await db.update(vouchers).set({ codeHash: voucherCodeHash(code), encryptedCode: encrypt(code), codeHint: code.slice(-4), issuedAt: new Date() })
    .where(eq(vouchers.id, base.voucher.id));
  const body = { voucherId: base.voucher.id, reviewedReceiptId: receipt!.id,
    verifiedPaymentReference: `BANK-${uuidv7()}`, paymentDestinationId: 'primary', receivedAmountKobo: 100_000 };
  return { ...base, userId, code, receipt: receipt!, body, snapshot, customerHeaders: await loginHeaders(userId) };
}
type Fixture = Awaited<ReturnType<typeof ready>>;
const confirm = (fixture: Fixture, key = uuidv7(), extra: Record<string, unknown> = {}) =>
  request(app).post('/v1/admin/check-in/confirm').set(adminHeaders).set('Idempotency-Key', key).send({ ...fixture.body, ...extra });
const attend = (id: string, key = uuidv7()) => request(app).post(`/v1/admin/sessions/${id}/check-in`)
  .set(adminHeaders).set('Idempotency-Key', key);
const terminate = (id: string, key = uuidv7()) => request(app).post(`/v1/admin/sessions/${id}/terminate`)
  .set(adminHeaders).set('Idempotency-Key', key).send({ reason: 'Customer requested an early end.' });
const revoke = (id: string, key = uuidv7()) => request(app).post(`/v1/admin/vouchers/${id}/revoke`)
  .set(adminHeaders).set('Idempotency-Key', key).send({ reason: 'Purchase cancelled by staff.' });

async function saved(fixture: Fixture) {
  const [purchase] = await db.select().from(purchaseSessions).where(eq(purchaseSessions.id, fixture.purchase.id));
  const [voucher] = await db.select().from(vouchers).where(eq(vouchers.id, fixture.voucher.id));
  const sessions = await db.select().from(usageSessions).where(eq(usageSessions.userId, fixture.userId));
  const jobs = await db.select().from(notificationJobs).where(and(eq(notificationJobs.userId, fixture.userId), eq(notificationJobs.type, 'SESSION_ACTIVATED')));
  return { purchase: purchase!, voucher: voucher!, sessions, jobs };
}

describe('activation transaction', () => {
  it('previews without mutation and atomically verifies, redeems, records attendance and queues activation', async () => {
    const fixture = await ready();
    const preview = await request(app).get(`/v1/admin/check-in/${fixture.code}`).set(adminHeaders).expect(200);
    expect(preview.body).toMatchObject({ eligibility: { canActivate: true, blockers: [] },
      proposedAccess: { kind: 'HOURLY', grantedMinutes: 240, expiresAt: '2026-10-02T13:00:00.000Z', closesAt: '2026-10-02T19:00:00.000Z' } });
    expect((await saved(fixture)).purchase.status).toBe('PENDING_VERIFICATION');
    await db.update(plans).set({ status: 'ARCHIVED' }).where(eq(plans.id, fixture.plan.id));
    const key = uuidv7();
    const result = await confirm(fixture, key).expect(201);
    expect(result.body).toMatchObject({ alreadyActivated: false,
      session: { effectiveStatus: 'ACTIVE', startBusinessDate: '2026-10-02', expiresAt: '2026-10-02T13:00:00.000Z',
        progress: { kind: 'HOURLY', attendingToday: true, remainingSeconds: 14_400 } },
      checkIn: { businessDate: '2026-10-02', closingAt: '2026-10-02T19:00:00.000Z', accessEndsAt: '2026-10-02T13:00:00.000Z' } });
    const rows = await saved(fixture);
    expect(rows.purchase.status).toBe('VERIFIED');
    expect(rows.voucher).toMatchObject({ status: 'REDEEMED', redeemedAt: new Date() });
    expect(rows.jobs).toHaveLength(1);
    expect(JSON.stringify(rows.jobs)).not.toContain(fixture.code);
    expect((await confirm(fixture, key).expect(201)).body).toEqual(result.body);
    const again = await confirm(fixture).expect(201);
    expect(again.body).toMatchObject({ alreadyActivated: true, session: { id: result.body.session.id }, checkIn: { id: result.body.checkIn.id } });
    expect(await db.select().from(checkIns).where(eq(checkIns.usageSessionId, result.body.session.id as string))).toHaveLength(1);
    const history = await request(app).get(`/v1/admin/vouchers/${fixture.voucher.id}`).set(adminHeaders).expect(200);
    expect(history.body.history.map((item: { event: string }) => item.event)).toContain('REDEEMED');
    expect(history.body).not.toHaveProperty('code');
  });

  it('creates one activation under concurrent retries and distinct keys', async () => {
    const fixture = await ready();
    const key = uuidv7();
    const same = await Promise.all([confirm(fixture, key).expect(201), confirm(fixture, key).expect(201)]);
    expect(same[0]!.body).toEqual(same[1]!.body);
    const different = await Promise.all([confirm(fixture).expect(201), confirm(fixture).expect(201)]);
    expect(different.every((result) => result.body.alreadyActivated)).toBe(true);
    expect((await saved(fixture)).sessions).toHaveLength(1);
    expect((await saved(fixture)).jobs).toHaveLength(1);
    await confirm(fixture, key, { receivedAmountKobo: 1 }).expect(409);
    const actions = await db.select().from(adminActions).where(and(eq(adminActions.adminId, adminId), eq(adminActions.action, 'SESSION_STARTED')));
    expect(actions).toHaveLength(1);
  });

  it('serializes concurrent first activations with different keys for the same voucher', async () => {
    const fixture = await ready();
    const results = await Promise.all([confirm(fixture).expect(201), confirm(fixture).expect(201)]);
    expect(results.map((result) => result.body.alreadyActivated).sort()).toEqual([false, true]);
    expect(results[0]!.body.session.id).toBe(results[1]!.body.session.id);
    expect((await saved(fixture)).jobs).toHaveLength(1);
  });

  it('can activate while a concurrent foreign-key reader holds a customer key-share lock', async () => {
    const fixture = await ready();
    await db.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, fixture.userId)).for('key share');
      // A stronger customer lock would block on this other transaction's FK-style lock.
      await confirm(fixture).timeout({ deadline: 2000 }).expect(201);
    });
    expect((await saved(fixture)).sessions).toHaveLength(1);
  });

  it('allows only one of two vouchers to occupy a customer’s active slot', async () => {
    const first = await ready();
    const second = await ready({ userId: first.userId });
    const results = await Promise.all([confirm(first), confirm(second)]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(results.find((result) => result.status === 409)!.body.code).toBe('USER_HAS_ACTIVE_SESSION');
    const loser = results[0]!.status === 409 ? first : second;
    expect((await saved(loser)).purchase.status).toBe('PENDING_VERIFICATION');
    expect((await saved(loser)).voucher.status).toBe('UNUSED');
  });

  it('rolls back the whole activation when its final event fails', async () => {
    const fixture = await ready();
    const original = events.emitAdminEvent;
    vi.spyOn(events, 'emitAdminEvent').mockImplementation(async (tx, type, payload) => {
      if (type === 'CHECK_IN_RECORDED') throw new Error('Event failure');
      return original(tx, type, payload);
    });
    const key = uuidv7();
    await confirm(fixture, key).expect(500);
    const rows = await saved(fixture);
    expect(rows.purchase.status).toBe('PENDING_VERIFICATION');
    expect(rows.voucher.status).toBe('UNUSED');
    expect(rows.sessions).toHaveLength(0);
    expect(rows.jobs).toHaveLength(0);
    expect(await db.select().from(requestKeys).where(and(eq(requestKeys.actorId, adminId), eq(requestKeys.key, key)))).toHaveLength(0);
    expect(await db.select().from(adminActions).where(eq(adminActions.adminId, adminId))).toHaveLength(0);
    expect(await db.select().from(adminEvents).where(sql`${adminEvents.payload}->>'userId' = ${fixture.userId}`)).toHaveLength(0);
    const [customer] = await db.select().from(users).where(eq(users.id, fixture.userId));
    expect(customer!.lastVerifiedPurchaseAt).toBeNull();
    vi.restoreAllMocks();
    await confirm(fixture, key).expect(201);
  });

  it('rechecks receipt version, amount, receiving account and customer status', async () => {
    const fixture = await ready();
    await confirm(fixture, uuidv7(), { receivedAmountKobo: 1 }).expect(409);
    await confirm(fixture, uuidv7(), { paymentDestinationId: 'unknown-bank' }).expect(422);
    const [replacement] = await db.insert(purchaseReceipts).values({ purchaseSessionId: fixture.purchase.id, version: 2,
      storageKey: uuidv7(), detectedContentType: 'application/pdf', checksum: uuidv7(), sizeBytes: 10, uploadedBy: fixture.userId }).returning();
    await db.update(purchaseSessions).set({ latestReceiptId: replacement!.id }).where(eq(purchaseSessions.id, fixture.purchase.id));
    const stale = await confirm(fixture).expect(409);
    expect(stale.body.code).toBe('RECEIPT_CHANGED');
    fixture.body.reviewedReceiptId = replacement!.id;
    await db.update(users).set({ status: 'SUSPENDED' }).where(eq(users.id, fixture.userId));
    const inactive = await confirm(fixture).expect(403);
    expect(inactive.body.code).toBe('ACCOUNT_INACTIVE');
    const preview = await request(app).get(`/v1/admin/check-in/${fixture.voucher.id}`).set(adminHeaders).expect(200);
    expect(preview.body.eligibility.canActivate).toBe(false);
    expect((await saved(fixture)).sessions).toHaveLength(0);
  });

  it('rolls bank verification back if closing is reached before access can be granted', async () => {
    const fixture = await ready();
    vi.setSystemTime(new Date('2026-10-02T18:59:30Z'));
    const original = events.emitAdminEvent;
    vi.spyOn(events, 'emitAdminEvent').mockImplementation(async (tx, type, payload) => {
      if (type === 'PURCHASE_VERIFIED') vi.setSystemTime(new Date('2026-10-02T19:00:00Z'));
      return original(tx, type, payload);
    });
    const result = await confirm(fixture, uuidv7(), { acknowledgedShortenedMinutes: 0 }).expect(409);
    expect(result.body.code).toBe('OUTSIDE_OPENING_HOURS');
    const rows = await saved(fixture);
    expect(rows.purchase.status).toBe('PENDING_VERIFICATION');
    expect(rows.voucher.status).toBe('UNUSED');
    expect(rows.sessions).toHaveLength(0);
    expect(rows.jobs).toHaveLength(0);
  });

  it('preserves a completed bank review when its receiving account is later removed', async () => {
    const fixture = await ready();
    const secondary = { ...originalDestinations[0]!, id: 'secondary' };
    config.paymentDestinations = [...originalDestinations, secondary];
    await request(app).post(`/v1/admin/purchases/${fixture.purchase.id}/verify`).set(adminHeaders).set('Idempotency-Key', uuidv7())
      .send({ reviewedReceiptId: fixture.receipt.id, verifiedPaymentReference: fixture.body.verifiedPaymentReference,
        verifiedPaymentDestinationId: secondary.id, verifiedAmountKobo: 100_000 }).expect(200);
    config.paymentDestinations = originalDestinations;
    await confirm(fixture, uuidv7(), { paymentDestinationId: secondary.id }).expect(201);
    expect((await saved(fixture)).purchase.verifiedPaymentDestinationId).toBe(secondary.id);
  });

  it('prevents a normalized transfer reference from activating two customers', async () => {
    const first = await ready();
    const second = await ready();
    const reference = `TRANSFER-${uuidv7()}`;
    first.body.verifiedPaymentReference = reference;
    second.body.verifiedPaymentReference = `  ${reference.toLowerCase()}  `;
    const results = await Promise.all([confirm(first), confirm(second)]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(results.find((result) => result.status === 409)!.body.code).toBe('PAYMENT_ALREADY_USED');
    const loser = results[0]!.status === 409 ? first : second;
    const rows = await saved(loser);
    expect(rows.sessions).toHaveLength(0);
    expect(rows.voucher.status).toBe('UNUSED');
    expect(rows.purchase.status).toBe('PENDING_VERIFICATION');
  });
});

describe('operating hours and access deadlines', () => {
  it('rejects pre-opening, exact closing, Sunday and holiday activation', async () => {
    const fixture = await ready();
    config.schedule.overrides = [{ date: '2026-10-05', closed: true }];
    for (const instant of ['2026-10-02T07:59:59Z', '2026-10-02T19:00:00Z', '2026-10-04T09:00:00Z', '2026-10-05T09:00:00Z']) {
      vi.setSystemTime(new Date(instant));
      expect((await confirm(fixture).expect(409)).body.code).toBe('OUTSIDE_OPENING_HOURS');
    }
    expect((await saved(fixture)).purchase.status).toBe('PENDING_VERIFICATION');
    vi.setSystemTime(new Date('2026-10-06T08:00:00Z')); // opening inclusive
    await confirm(fixture).expect(201);
  });

  it('requires the current shortened-time acknowledgement and preserves that closing deadline', async () => {
    const fixture = await ready();
    vi.setSystemTime(new Date('2026-10-02T17:30:00Z'));
    const preview = await request(app).get(`/v1/admin/check-in/${fixture.voucher.id}`).set(adminHeaders).expect(200);
    expect(preview.body.proposedAccess).toMatchObject({ shortened: true, grantedMinutes: 90 });
    await confirm(fixture).expect(422);
    vi.setSystemTime(new Date('2026-10-02T17:31:00Z'));
    const stale = await confirm(fixture, uuidv7(), { acknowledgedShortenedMinutes: 90 }).expect(422);
    expect(stale.body.details.proposedAccess.grantedMinutes).toBe(89);
    const result = await confirm(fixture, uuidv7(), { acknowledgedShortenedMinutes: 89 }).expect(201);
    expect(result.body.session).toMatchObject({ expiresAt: '2026-10-02T19:00:00.000Z', shortenedFromMinutes: 240 });
    vi.setSystemTime(new Date('2026-10-02T19:00:00Z'));
    expect((await attend(result.body.session.id as string).expect(409)).body.code).toBe('SESSION_EXPIRED');
    const active = await request(app).get('/v1/me/sessions/active').set(fixture.customerHeaders).expect(200);
    expect(active.body.session).toBeNull();
    const past = await request(app).get('/v1/me/sessions').set(fixture.customerHeaders).query({ status: 'EXPIRED' }).expect(200);
    expect(past.body.items[0]).toMatchObject({ status: 'ACTIVE', effectiveStatus: 'EXPIRED', progress: { remainingSeconds: 0, attendingToday: false } });
  });

  it('supports the configured block policy and a final sub-minute acknowledgement of zero', async () => {
    const fixture = await ready();
    vi.setSystemTime(new Date('2026-10-02T18:59:30Z'));
    config.lateHourlyPolicy = 'BLOCK_LATE_ACTIVATION';
    expect((await confirm(fixture).expect(409)).body.code).toBe('INSUFFICIENT_TIME_BEFORE_CLOSING');
    config.lateHourlyPolicy = 'ALLOW_SHORTENED_WITH_ACK';
    const result = await confirm(fixture, uuidv7(), { acknowledgedShortenedMinutes: 0 }).expect(201);
    expect(result.body.session.progress.remainingSeconds).toBe(30);
  });

  it('ends a single-day pass at WAT closing and expires stale rows before a new activation', async () => {
    const first = await ready({ durationUnit: 'DAYS', durationValue: 1 });
    const active = await confirm(first).expect(201);
    expect(active.body.session).toMatchObject({ expiresAt: '2026-10-02T19:00:00.000Z', progress: { daysUsed: 1, daysTotal: 1 } });
    vi.setSystemTime(new Date('2026-10-03T08:00:00Z'));
    expect((await attend(active.body.session.id as string).expect(409)).body.code).toBe('SESSION_EXPIRED');
    const second = await ready({ userId: first.userId });
    await confirm(second).expect(201);
    const [old] = await db.select().from(usageSessions).where(eq(usageSessions.id, active.body.session.id as string));
    expect(old!.status).toBe('EXPIRED');
    const slot = await db.select().from(usageSessions).where(and(eq(usageSessions.userId, first.userId), eq(usageSessions.status, 'ACTIVE')));
    expect(slot).toHaveLength(1);
  });
});

describe('attendance days', () => {
  it('counts visited WAT dates once, skips absences and sets expiry only on the final date', async () => {
    const fixture = await ready({ durationUnit: 'DAYS', durationValue: 3 });
    const first = await confirm(fixture).expect(201);
    const id = first.body.session.id as string;
    expect(first.body.session).toMatchObject({ expiresAt: null, progress: { daysUsed: 1, daysRemaining: 2 } });
    vi.setSystemTime(new Date('2026-10-03T09:00:00Z'));
    const absent = await request(app).get('/v1/me/sessions/active').set(fixture.customerHeaders).expect(200);
    expect(absent.body.session).toMatchObject({ currentAccessEndsAt: null, progress: { attendingToday: false, remainingSeconds: null, daysUsed: 1 } });
    const blocked = await ready({ userId: fixture.userId });
    expect((await confirm(blocked).expect(409)).body.code).toBe('USER_HAS_ACTIVE_SESSION');
    vi.setSystemTime(new Date('2026-10-04T09:00:00Z'));
    expect((await attend(id).expect(409)).body.code).toBe('OUTSIDE_OPENING_HOURS');
    vi.setSystemTime(new Date('2026-10-05T09:00:00Z'));
    const arrivals = await Promise.all([attend(id).expect(200), attend(id).expect(200)]);
    expect(arrivals.map((result) => result.body.created).sort()).toEqual([false, true]);
    expect(arrivals.every((result) => result.body.session.progress.daysUsed === 2)).toBe(true);
    expect(arrivals[0]!.body.checkIn.id).toBe(arrivals[1]!.body.checkIn.id);
    vi.setSystemTime(new Date('2026-10-07T09:00:00Z'));
    const final = await attend(id).expect(200);
    expect(final.body.session).toMatchObject({ expiresAt: '2026-10-07T19:00:00.000Z', progress: { daysUsed: 3, daysRemaining: 0 } });
    const repeated = await attend(id).expect(200);
    expect(repeated.body.created).toBe(false);
    expect(repeated.body.session.progress.daysUsed).toBe(3);
    const detail = await request(app).get(`/v1/admin/sessions/${id}`).set(adminHeaders).expect(200);
    expect(detail.body.checkIns.map((arrival: { businessDate: string }) => arrival.businessDate)).toEqual(['2026-10-02', '2026-10-05', '2026-10-07']);
    vi.setSystemTime(new Date('2026-10-07T19:00:00Z'));
    expect((await attend(id).expect(409)).body.code).toBe('SESSION_EXPIRED');
  });

  it('keeps saved closing times after config changes and requires a new key for a later date', async () => {
    const fixture = await ready({ durationUnit: 'DAYS', durationValue: 3 });
    const first = await confirm(fixture).expect(201);
    const id = first.body.session.id as string;
    const key = uuidv7();
    const repeat = await attend(id, key).expect(200);
    config.schedule.overrides = [{ date: '2026-10-02', open: '09:00', close: '21:00' }];
    vi.setSystemTime(new Date('2026-10-02T19:30:00Z')); // new hours do not extend saved access
    expect((await attend(id).expect(409)).body.code).toBe('SESSION_EXPIRED');
    vi.setSystemTime(new Date('2026-10-05T09:00:00Z'));
    expect((await attend(id, key).expect(200)).body).toEqual(repeat.body);
    const actual = await attend(id).expect(200);
    expect(actual.body).toMatchObject({ created: true, checkIn: { businessDate: '2026-10-05' }, session: { progress: { daysUsed: 2 } } });
  });
});

describe('termination, revocation and compatibility route', () => {
  it('terminates a suspended customer’s session without erasing history and frees the slot', async () => {
    const fixture = await ready({ durationUnit: 'DAYS', durationValue: 7 });
    const first = await confirm(fixture).expect(201);
    const id = first.body.session.id as string;
    await db.update(users).set({ status: 'SUSPENDED' }).where(eq(users.id, fixture.userId));
    expect((await attend(id).expect(403)).body.code).toBe('ACCOUNT_INACTIVE');
    const key = uuidv7();
    const ended = await terminate(id, key).expect(200);
    expect(ended.body).toMatchObject({ effectiveStatus: 'TERMINATED', terminatedBy: { id: adminId },
      progress: { remainingSeconds: 0, attendingToday: false }, checkIns: [{ id: first.body.checkIn.id }] });
    expect((await terminate(id, key).expect(200)).body).toEqual(ended.body);
    await db.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, fixture.userId));
    expect((await attend(id).expect(409)).body.code).toBe('SESSION_TERMINATED');
    const second = await ready({ userId: fixture.userId });
    await confirm(second).expect(201);
    expect((await saved(fixture)).voucher.status).toBe('REDEEMED');
  });

  it('revokes an unused voucher, cancels its purchase and queues one notification', async () => {
    const fixture = await ready();
    const key = uuidv7();
    const result = await revoke(fixture.voucher.id, key).expect(200);
    expect(result.body).toMatchObject({ status: 'REVOKED', purchaseStatus: 'CANCELLED' });
    expect((await revoke(fixture.voucher.id, key).expect(200)).body).toEqual(result.body);
    expect((await confirm(fixture).expect(409)).body.code).toBe('VOUCHER_REVOKED');
    const jobs = await db.select().from(notificationJobs).where(and(eq(notificationJobs.userId, fixture.userId), eq(notificationJobs.type, 'VOUCHER_REVOKED')));
    expect(jobs).toHaveLength(1);
    expect((await request(app).get(`/v1/me/vouchers/${fixture.code}`).set(fixture.customerHeaders).expect(200)).body.code).toBeNull();
  });

  it('serializes activation versus revocation without contradictory states', async () => {
    const fixture = await ready();
    const [activation, cancellation] = await Promise.all([confirm(fixture), revoke(fixture.voucher.id)]);
    const rows = await saved(fixture);
    if (activation.status === 201) {
      expect(cancellation.status).toBe(409);
      expect(cancellation.body.code).toBe('VOUCHER_REDEEMED');
      expect(rows.voucher.status).toBe('REDEEMED');
      expect(rows.purchase.status).toBe('VERIFIED');
      expect(rows.sessions).toHaveLength(1);
    } else {
      expect(activation.status).toBe(409);
      expect(activation.body.code).toBe('VOUCHER_REVOKED');
      expect(cancellation.status).toBe(200);
      expect(rows.voucher.status).toBe('REVOKED');
      expect(rows.purchase.status).toBe('CANCELLED');
      expect(rows.sessions).toHaveLength(0);
    }
  });

  it('retains transfer uniqueness after cancellation of a verified, unused voucher', async () => {
    const fixture = await ready();
    await request(app).post(`/v1/admin/purchases/${fixture.purchase.id}/verify`).set(adminHeaders).set('Idempotency-Key', uuidv7())
      .send({ reviewedReceiptId: fixture.receipt.id, verifiedPaymentReference: fixture.body.verifiedPaymentReference,
        verifiedPaymentDestinationId: 'primary', verifiedAmountKobo: 100_000 }).expect(200);
    await revoke(fixture.voucher.id).expect(200);
    const other = await ready();
    const result = await confirm(other, uuidv7(), { verifiedPaymentReference: fixture.body.verifiedPaymentReference }).expect(409);
    expect(result.body.code).toBe('PAYMENT_ALREADY_USED');
    const rows = await saved(fixture);
    expect(rows.purchase.status).toBe('CANCELLED');
    expect(rows.purchase.verifiedPaymentReference).toBe(fixture.body.verifiedPaymentReference.toUpperCase());
  });

  it('requires complete saved bank review on code check-in and shares attendance rules', async () => {
    const fixture = await ready({ durationUnit: 'DAYS', durationValue: 3 });
    const path = `/v1/admin/vouchers/${fixture.code}/check-in`;
    const arrive = () => request(app).post(path).set(adminHeaders).set('Idempotency-Key', uuidv7()).send({});
    expect((await arrive().expect(409)).body.code).toBe('INVALID_STATE');
    await request(app).post(`/v1/admin/purchases/${fixture.purchase.id}/verify`).set(adminHeaders).set('Idempotency-Key', uuidv7())
      .send({ reviewedReceiptId: fixture.receipt.id, verifiedPaymentReference: fixture.body.verifiedPaymentReference,
        verifiedPaymentDestinationId: 'primary', verifiedAmountKobo: 100_000 }).expect(200);
    const first = await arrive().expect(200);
    expect(first.body).toMatchObject({ daysUsed: 1, status: 'ACTIVE' });
    expect((await arrive().expect(200)).body.sessionId).toBe(first.body.sessionId);
    vi.setSystemTime(new Date('2026-10-05T09:00:00Z'));
    expect((await arrive().expect(200)).body.daysUsed).toBe(2);
    const preview = await request(app).get(`/v1/admin/check-in/${fixture.code}`).set(adminHeaders).expect(200);
    expect(preview.body).toMatchObject({ eligibility: { canActivate: false }, activeSession: { id: first.body.sessionId } });
  });
});

describe('customer session queries', () => {
  it('scopes exact timestamp cursors, applies WAT date filters and hides other customers’ sessions', async () => {
    const user = await createUser();
    const headers = await loginHeaders(user.id);
    const ids: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const fixture = await ready({ userId: user.id });
      const result = await confirm(fixture).expect(201);
      const id = result.body.session.id as string;
      ids.push(id);
      await terminate(id).expect(200);
      await db.update(usageSessions).set({ startedAt: sql`${`2026-10-02T22:59:59.00000${i}Z`}::timestamptz` }).where(eq(usageSessions.id, id));
    }
    const boundary = await ready({ userId: user.id });
    const boundarySession = await confirm(boundary).expect(201);
    await terminate(boundarySession.body.session.id as string).expect(200);
    await db.update(usageSessions).set({ startedAt: new Date('2026-10-02T23:00:00Z') })
      .where(eq(usageSessions.id, boundarySession.body.session.id as string)); // next WAT date
    const other = await ready();
    await confirm(other).expect(201);
    const query = { order: 'asc', status: 'TERMINATED', startedFrom: '2026-10-02', startedTo: '2026-10-02', limit: 2 };
    const first = await request(app).get('/v1/me/sessions').set(headers).query(query).expect(200);
    const second = await request(app).get('/v1/me/sessions').set(headers).query({ ...query, cursor: first.body.nextCursor }).expect(200);
    expect([...first.body.items, ...second.body.items].map((session: { id: string }) => session.id)).toEqual(ids);
    expect(second.body.nextCursor).toBeNull();
    await request(app).get('/v1/me/sessions').set(other.customerHeaders).query({ ...query, cursor: first.body.nextCursor }).expect(422);
    await request(app).get('/v1/me/sessions').set(headers).query({ ...query, status: 'EXPIRED', cursor: first.body.nextCursor }).expect(422);
    await request(app).get('/v1/me/sessions').set(headers).query({ startedFrom: '2026-10-03', startedTo: '2026-10-02' }).expect(422);
    expect((await request(app).get('/v1/me/sessions/active').set(headers).expect(200)).body.session).toBeNull();
    await request(app).get(`/v1/admin/sessions/${ids[0]}`).set(headers).expect(403);
  });
});
