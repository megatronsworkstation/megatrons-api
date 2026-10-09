import { and, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { adminActions, authSessions, checkIns, customerInvitations, notificationJobs, purchaseReceipts, purchaseSessions, usageSessions, users, vouchers } from '../src/db/schema/index.js';
import { decrypt } from '../src/lib/crypto.js';
import * as events from '../src/modules/admin/events.js';
import { createPurchaseWithVoucher, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
let adminId: string;
let headers: Record<string, string>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-02T09:00:00Z'));
  const admin = await createUser({ type: 'ADMIN' });
  adminId = admin.id;
  headers = await loginHeaders(admin.id);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
afterAll(closeDb);
const write = (path: string, body: Record<string, unknown>, key = uuidv7()) => request(app).post(`/v1/admin${path}`).set(headers).set('Idempotency-Key', key).send(body);

async function sessionFixture(userId: string, expiry: Date | null, status: 'ACTIVE' | 'EXPIRED' = 'ACTIVE') {
  const base = await createPurchaseWithVoucher(userId);
  const snapshot = expiry === null ? { ...base.snapshot, durationUnit: 'DAYS' as const, durationValue: 3, dayCountingMode: 'ATTENDANCE_DAYS' as const } : base.snapshot;
  await db.update(purchaseSessions).set({ status: 'VERIFIED', planSnapshot: snapshot }).where(eq(purchaseSessions.id, base.purchase.id));
  await db.update(vouchers).set({ status: 'REDEEMED', redeemedAt: new Date() }).where(eq(vouchers.id, base.voucher.id));
  const [session] = await db.insert(usageSessions).values({ userId, voucherId: base.voucher.id, purchaseSessionId: base.purchase.id,
    planSnapshot: snapshot, startedAt: new Date('2026-10-02T08:00:00Z'), startBusinessDate: '2026-10-02',
    expiresAt: expiry, daysUsed: expiry === null ? 1 : null, status }).returning();
  return session!;
}

async function collect(path: string, query: Record<string, unknown>) {
  const items: { id: string; name?: string | null }[] = [];
  let cursor: string | null = null;
  do {
    const response = await request(app).get(`/v1/admin${path}`).set(headers).query({ ...query, ...(cursor ? { cursor } : {}) }).expect(200);
    items.push(...response.body.items);
    cursor = response.body.nextCursor as string | null;
    if (items.length > 20) throw new Error('Pagination did not terminate');
  } while (cursor);
  return items;
}

describe('customer administration', () => {
  it('creates an unverified USER and one private invitation under concurrent replay', async () => {
    const body = { name: 'Ada', email: `${uuidv7()}@example.com` };
    const key = uuidv7();
    const results = await Promise.all([write('/users', body, key).expect(201), write('/users', body, key).expect(201)]);
    expect(results[0]!.body).toEqual(results[1]!.body);
    const customer = results[0]!.body;
    expect(customer).toMatchObject({ role: 'USER', status: 'ACTIVE', emailVerifiedAt: null, googleLinked: false, invitation: { id: expect.any(String) } });
    const invites = await db.select().from(customerInvitations).where(eq(customerInvitations.userId, customer.id as string));
    expect(invites).toHaveLength(1);
    const token = decrypt(invites[0]!.encryptedToken);
    expect(JSON.stringify(customer)).not.toContain(token);
    const jobs = await db.select().from(notificationJobs).where(eq(notificationJobs.userId, customer.id as string));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.type).toBe('ACCOUNT_INVITATION');
    expect(JSON.stringify(jobs)).not.toContain(token);
    await write('/users', { ...body, email: body.email.toUpperCase() }).expect(409);
    await write('/users', { ...body, email: `${uuidv7()}@example.com`, role: 'ADMIN' }).expect(422);
    await write('/users', { ...body, email: `${uuidv7()}@example.com` }, key).expect(409);
  });

  it('edits name/phone while protecting email, role and administrator identities', async () => {
    const customer = await createUser({ phone: '+2348000000000' });
    const key = uuidv7();
    const update = () => request(app).patch(`/v1/admin/users/${customer.id}`).set(headers).set('Idempotency-Key', key).send({ name: 'Ada Updated', phone: null });
    const changed = await update().expect(200);
    expect(changed.body).toMatchObject({ name: 'Ada Updated', phone: null, email: customer.email, role: 'USER' });
    expect((await update().expect(200)).body).toEqual(changed.body);
    for (const body of [{ email: 'different@example.com' }, { role: 'ADMIN' }, { status: 'DEACTIVATED' }]) {
      await request(app).patch(`/v1/admin/users/${customer.id}`).set(headers).set('Idempotency-Key', uuidv7()).send(body).expect(422);
    }
    await request(app).patch(`/v1/admin/users/${adminId}`).set(headers).set('Idempotency-Key', uuidv7()).send({ name: 'Changed Admin' }).expect(403);
    await write(`/users/${adminId}/suspend`, { reason: 'Invalid admin target' }).expect(403);
  });

  it('suspends and revokes logins/invitations without pausing usage; reactivation needs a new login', async () => {
    const customer = await write('/users', { name: 'Customer', email: `${uuidv7()}@example.com` }).expect(201);
    const id = customer.body.id as string;
    const cookie = await loginHeaders(id);
    const session = await sessionFixture(id, null);
    const key = uuidv7();
    const suspended = await write(`/users/${id}/suspend`, { reason: 'Review account activity' }, key).expect(200);
    expect(suspended.body).toMatchObject({ status: 'SUSPENDED', hasActiveSession: true, invitation: null });
    expect((await write(`/users/${id}/suspend`, { reason: 'Review account activity' }, key).expect(200)).body).toEqual(suspended.body);
    expect((await db.select().from(authSessions).where(eq(authSessions.userId, id))).every((row) => row.revokedAt)).toBe(true);
    expect((await db.select().from(customerInvitations).where(eq(customerInvitations.userId, id))).every((row) => row.revokedAt)).toBe(true);
    expect((await db.select().from(usageSessions).where(eq(usageSessions.id, session.id)))[0]!.status).toBe('ACTIVE');
    await request(app).get('/v1/me').set(cookie).expect(401);
    await write(`/users/${id}/reactivate`, { reason: 'Review completed' }).expect(200);
    await request(app).get('/v1/me').set(cookie).expect(401);
    await write(`/users/${id}/deactivate`, { reason: 'Customer requested closure' }).expect(200);
    await write(`/users/${id}/suspend`, { reason: 'Cannot replace deactivation' }).expect(409);
    const read = await request(app).get(`/v1/admin/users/${id}`).set(headers).expect(200);
    expect(read.body).toMatchObject({ status: 'DEACTIVATED', deactivationReason: 'Customer requested closure' });
    expect(await db.select().from(purchaseSessions).where(eq(purchaseSessions.userId, id))).toHaveLength(1);
  });

  it('rolls customer creation and invitation jobs back when the transaction fails', async () => {
    const email = `${uuidv7()}@example.com`;
    const key = uuidv7();
    const original = events.emitAdminEvent;
    vi.spyOn(events, 'emitAdminEvent').mockImplementation(async (tx, type, payload) => {
      if (type === 'CUSTOMER_INVITED') throw new Error('Event failure');
      return original(tx, type, payload);
    });
    await write('/users', { name: 'Rollback', email }, key).expect(500);
    expect(await db.select().from(users).where(eq(users.emailNormalized, email))).toHaveLength(0);
    expect(await db.select().from(notificationJobs).where(eq(notificationJobs.toEmail, email))).toHaveLength(0);
    vi.restoreAllMocks();
    await write('/users', { name: 'Rollback', email }, key).expect(201);
  });
});

describe('admin cursor lists', () => {
  it('sorts nullable customer fields last in both directions and keeps exact timestamp cursors scoped', async () => {
    const prefix = uuidv7();
    const a = await createUser({ name: 'A', email: `${prefix}-a@example.com`, emailNormalized: `${prefix}-a@example.com` });
    const b = await createUser({ name: 'B', email: `${prefix}-b@example.com`, emailNormalized: `${prefix}-b@example.com` });
    const empty = await createUser({ name: null, email: `${prefix}-n@example.com`, emailNormalized: `${prefix}-n@example.com` });
    await db.update(users).set({ lastPurchaseAt: sql`'2026-10-02T22:59:59.000001Z'::timestamptz` }).where(eq(users.id, a.id));
    await db.update(users).set({ lastPurchaseAt: sql`'2026-10-02T22:59:59.000002Z'::timestamptz` }).where(eq(users.id, b.id));
    for (const sort of ['name', 'lastPurchaseAt']) for (const order of ['asc', 'desc']) {
      const items = await collect('/users', { search: prefix, role: 'USER', sort, order, limit: 1 });
      expect(items.map((item) => item.id)).toEqual(order === 'asc' ? [a.id, b.id, empty.id] : [b.id, a.id, empty.id]);
    }
    const query = { search: prefix, sort: 'lastPurchaseAt', order: 'asc', limit: 1 };
    const first = await request(app).get('/v1/admin/users').set(headers).query(query).expect(200);
    const otherAdmin = await loginHeaders((await createUser({ type: 'ADMIN' })).id);
    await request(app).get('/v1/admin/users').set(otherAdmin).query({ ...query, cursor: first.body.nextCursor }).expect(422);
    await request(app).get('/v1/admin/users').set(headers).query({ ...query, status: 'SUSPENDED', cursor: first.body.nextCursor }).expect(422);
    const filtered = await request(app).get('/v1/admin/users').set(headers).query({ search: prefix, lastPurchaseFrom: '2026-10-02', lastPurchaseTo: '2026-10-02' }).expect(200);
    expect(new Set(filtered.body.items.map((row: { id: string }) => row.id))).toEqual(new Set([a.id, b.id]));
    await request(app).get('/v1/admin/users').set(headers).query({ joinedFrom: '2026-10-03', joinedTo: '2026-10-02' }).expect(422);
  });

  it('supports Unicode name cursors and treats search wildcards as literal input', async () => {
    const prefix = uuidv7();
    for (const suffix of ['a', 'b']) await createUser({ name: 'あ'.repeat(100) + suffix,
      email: `${prefix}-${suffix}@example.com`, emailNormalized: `${prefix}-${suffix}@example.com` });
    const query = { search: prefix, sort: 'name', order: 'asc', limit: 1 };
    const first = await request(app).get('/v1/admin/users').set(headers).query(query).expect(200);
    expect(first.body.nextCursor.length).toBeGreaterThan(500);
    const second = await request(app).get('/v1/admin/users').set(headers).query({ ...query, cursor: first.body.nextCursor }).expect(200);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
    const scope = uuidv7();
    const literal = await createUser({ name: `${scope}%literal` });
    await createUser({ name: `${scope}-literal` });
    const search = await request(app).get('/v1/admin/users').set(headers).query({ search: `${scope}%` }).expect(200);
    expect(search.body.items.map((row: { id: string }) => row.id)).toEqual([literal.id]);
  });

  it('paginates nullable purchase review dates and flags duplicate evidence in older receipts', async () => {
    const customer = await createUser();
    const first = await createPurchaseWithVoucher(customer.id);
    const second = await createPurchaseWithVoucher(customer.id);
    const third = await createPurchaseWithVoucher(customer.id);
    await db.update(purchaseSessions).set({ submittedAt: new Date('2026-10-02T08:00:00Z') }).where(eq(purchaseSessions.id, first.purchase.id));
    await db.update(purchaseSessions).set({ submittedAt: new Date('2026-10-02T09:00:00Z') }).where(eq(purchaseSessions.id, second.purchase.id));
    const other = await createPurchaseWithVoucher((await createUser()).id);
    const checksum = uuidv7();
    const receipt = (purchaseId: string, userId: string, version: number, hash: string) => db.insert(purchaseReceipts)
      .values({ purchaseSessionId: purchaseId, uploadedBy: userId, version, storageKey: uuidv7(), checksum: hash, detectedContentType: 'image/png', sizeBytes: 10 }).returning();
    await receipt(first.purchase.id, customer.id, 1, checksum);
    await receipt(other.purchase.id, other.purchase.userId, 1, checksum);
    const [latest] = await receipt(first.purchase.id, customer.id, 2, uuidv7());
    await db.update(purchaseSessions).set({ latestReceiptId: latest!.id }).where(eq(purchaseSessions.id, first.purchase.id));
    const rows = await collect('/purchases', { userId: customer.id, sort: 'submittedAt', order: 'asc', limit: 1 });
    expect(rows.map((row) => row.id)).toEqual([first.purchase.id, second.purchase.id, third.purchase.id]);
    const list = await request(app).get('/v1/admin/purchases').set(headers).query({ userId: customer.id }).expect(200);
    const duplicate = list.body.items.find((row: { id: string }) => row.id === first.purchase.id);
    expect(duplicate).toMatchObject({ hasDuplicateReceipt: true, latestReceipt: { version: 2, duplicateOf: [] } });
    const filtered = await request(app).get('/v1/admin/purchases').set(headers)
      .query({ userId: customer.id, submittedFrom: '2026-10-02', submittedTo: '2026-10-02' }).expect(200);
    expect(filtered.body.items).toHaveLength(2);
    await request(app).get('/v1/admin/purchases').set(headers).query({ reviewedFrom: '2026-10-03', reviewedTo: '2026-10-02' }).expect(422);
  });

  it('classifies stale and absent sessions consistently with customer metadata and paginates arrivals by WAT date', async () => {
    const prefix = uuidv7();
    const currentUser = await createUser({ name: `${prefix} current` });
    const staleUser = await createUser({ name: `${prefix} stale` });
    const absentUser = await createUser({ name: `${prefix} absent` });
    const current = await sessionFixture(currentUser.id, new Date('2026-10-02T13:00:00Z'));
    const stale = await sessionFixture(staleUser.id, new Date('2026-10-02T08:59:59Z'));
    const absent = await sessionFixture(absentUser.id, null);
    const active = await collect('/sessions/active', { search: prefix, limit: 1 });
    expect(new Set(active.map((row) => row.id))).toEqual(new Set([current.id, absent.id]));
    const past = await request(app).get('/v1/admin/sessions').set(headers).query({ search: prefix, status: 'EXPIRED' }).expect(200);
    expect(past.body.items).toMatchObject([{ id: stale.id, status: 'ACTIVE', effectiveStatus: 'EXPIRED' }]);
    expect((await request(app).get(`/v1/admin/users/${staleUser.id}`).set(headers).expect(200)).body.hasActiveSession).toBe(false);
    expect((await request(app).get(`/v1/admin/users/${absentUser.id}`).set(headers).expect(200)).body.hasActiveSession).toBe(true);
    const first = await request(app).get('/v1/admin/sessions/active').set(headers).query({ search: prefix, limit: 1 }).expect(200);
    await request(app).get('/v1/admin/sessions').set(headers).query({ search: prefix, limit: 1, cursor: first.body.nextCursor }).expect(422);
    const prior = await sessionFixture(currentUser.id, new Date('2026-10-03T13:00:00Z'), 'EXPIRED');
    for (const [index, row] of [current, prior].entries()) await db.insert(checkIns).values({ usageSessionId: row.id,
      businessDate: '2026-10-03', checkedInBy: adminId, checkedInAt: new Date(`2026-10-02T23:0${index}:00Z`),
      accessEndsAt: new Date('2026-10-03T19:00:00Z'), closingAt: new Date('2026-10-03T19:00:00Z') });
    vi.setSystemTime(new Date('2026-10-02T23:10:00Z'));
    const arrivals = await collect('/check-ins/today', { date: '2026-10-03', userId: currentUser.id, limit: 1 });
    expect(arrivals).toHaveLength(2);
    const arrival = await request(app).get('/v1/admin/check-ins/today').set(headers).query({ userId: currentUser.id }).expect(200);
    expect(arrival.body.items[0]).toMatchObject({ businessDate: '2026-10-03', customer: { id: currentUser.id }, checkedInBy: { id: adminId } });
  });

  it('filters voucher summaries without exposing code or encryption columns and enforces admin access', async () => {
    const user = await createUser();
    const first = await createPurchaseWithVoucher(user.id);
    const second = await createPurchaseWithVoucher(user.id);
    await db.update(vouchers).set({ issuedAt: new Date('2026-10-02T08:00:00Z') }).where(eq(vouchers.id, first.voucher.id));
    await db.update(vouchers).set({ issuedAt: new Date('2026-10-02T09:00:00Z') }).where(eq(vouchers.id, second.voucher.id));
    const rows = await collect('/vouchers', { userId: user.id, status: 'UNUSED', issuedFrom: '2026-10-02', issuedTo: '2026-10-02', limit: 1 });
    expect(new Set(rows.map((row) => row.id))).toEqual(new Set([first.voucher.id, second.voucher.id]));
    expect(rows[0]).not.toHaveProperty('encryptedCode');
    expect(rows[0]).not.toHaveProperty('code');
    await request(app).get('/v1/admin/vouchers').set(await loginHeaders(user.id)).expect(403);
    await request(app).get('/v1/admin/users').expect(401);
  });
});

describe('voucher resend outbox', () => {
  it('queues the existing voucher once per request key, audits it and rejects inactive/revoked recipients', async () => {
    const customer = await createUser();
    const fixture = await createPurchaseWithVoucher(customer.id);
    const key = uuidv7();
    const path = `/vouchers/${fixture.voucher.id}/resend`;
    await write(path, {}, key).expect(202);
    await write(path, {}, key).expect(202);
    const jobs = await db.select().from(notificationJobs).where(and(eq(notificationJobs.userId, customer.id), eq(notificationJobs.type, 'VOUCHER_RESENT')));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({ voucherId: fixture.voucher.id });
    expect(jobs[0]!.payload).not.toHaveProperty('code');
    const detail = await request(app).get(`/v1/admin/vouchers/${fixture.voucher.id}`).set(headers).expect(200);
    expect(detail.body.history.filter((entry: { event: string }) => entry.event === 'RESENT')).toHaveLength(1);
    await write(`/users/${customer.id}/suspend`, { reason: 'Account review' }).expect(200);
    await write(path, {}).expect(403);
    await write(`/users/${customer.id}/reactivate`, { reason: 'Review completed' }).expect(200);
    await write(`/vouchers/${fixture.voucher.id}/revoke`, { reason: 'Customer cancelled' }).expect(200);
    await write(path, {}).expect(409);
    expect(await db.select().from(adminActions).where(and(eq(adminActions.adminId, adminId), eq(adminActions.action, 'VOUCHER_RESENT')))).toHaveLength(1);
  });
});
