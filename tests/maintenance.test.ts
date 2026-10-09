import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { closeDb, getDb } from '../src/db/client.js';
import { adminEvents, authSessions, checkIns, customerInvitations, oauthStates, purchaseReceipts,
  rateLimits, receiptObjectReservations, receiptUploads, requestKeys, usageSessions, users } from '../src/db/schema/index.js';
import { encrypt, randomToken } from '../src/lib/crypto.js';
import * as events from '../src/modules/admin/events.js';
import { cleanMetadata, cleanReceiptObjects, expireSessions, runMaintenance } from '../src/modules/system/maintenance.js';
import { createPurchaseWithVoucher, createUser } from './helpers.js';

const db = getDb();
const old = new Date('1999-10-01T00:00:00Z');
const current = new Date('2000-01-01T09:00:00Z');
const future = new Date('2000-02-01T09:00:00Z');
let reservationIds: string[];
let uploadIds: string[];
beforeEach(() => {
  // Earlier than other suites' fixtures: global metadata sweeps leave those untouched.
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(current);
  reservationIds = []; uploadIds = [];
});
afterEach(async () => {
  if (reservationIds.length) await db.delete(receiptObjectReservations).where(inArray(receiptObjectReservations.id, reservationIds));
  if (uploadIds.length) await db.delete(receiptUploads).where(inArray(receiptUploads.id, uploadIds));
  vi.restoreAllMocks(); vi.useRealTimers();
});
afterAll(closeDb);
async function reserve(key: string, expiresAt = old) {
  const [row] = await db.insert(receiptObjectReservations).values({ storageKey: key, expiresAt }).returning();
  reservationIds.push(row!.id); return row!;
}
async function session(expiresAt: Date | null) {
  const customer = await createUser();
  const base = await createPurchaseWithVoucher(customer.id);
  const [row] = await db.insert(usageSessions).values({ userId: customer.id, voucherId: base.voucher.id,
    purchaseSessionId: base.purchase.id, planSnapshot: base.snapshot, startedAt: old,
    startBusinessDate: '1999-10-01', expiresAt }).returning();
  return { customer, ...base, session: row! };
}

describe('scheduled expiry and metadata retention', () => {
  it('expires at the exact exclusive deadline, preserves absent-day sessions and history, and emits once', async () => {
    const expired = await session(current);
    const attendance = await session(null);
    const notYet = await session(new Date(current.getTime() + 1));
    const admin = await createUser({ type: 'ADMIN' });
    await db.insert(checkIns).values({ usageSessionId: expired.session.id, checkedInBy: admin.id, businessDate: '1999-10-01',
      checkedInAt: old, accessEndsAt: current, closingAt: current });
    expect(await expireSessions(db, current)).toBeGreaterThanOrEqual(1);
    expect((await db.select().from(usageSessions).where(eq(usageSessions.id, expired.session.id)))[0]!.status).toBe('EXPIRED');
    for (const id of [attendance.session.id, notYet.session.id]) {
      expect((await db.select().from(usageSessions).where(eq(usageSessions.id, id)))[0]!.status).toBe('ACTIVE');
    }
    await expireSessions(db, current);
    expect(await db.select().from(checkIns).where(eq(checkIns.usageSessionId, expired.session.id))).toHaveLength(1);
    const emitted = await db.select().from(adminEvents).where(eq(adminEvents.type, 'SESSION_EXPIRED'));
    expect(emitted.filter((row) => row.payload.usageSessionId === expired.session.id)).toHaveLength(1);
  });

  it('rolls expiry back if its event cannot commit', async () => {
    const fixture = await session(current);
    vi.spyOn(events, 'emitAdminEvent').mockRejectedValueOnce(new Error('synthetic event failure'));
    await expect(expireSessions(db, current)).rejects.toThrow('synthetic event failure');
    expect((await db.select().from(usageSessions).where(eq(usageSessions.id, fixture.session.id)))[0]!.status).toBe('ACTIVE');
  });

  it('prunes authentication rows in FK order while protecting still-referenced rows and fresh retry keys', async () => {
    const admin = await createUser({ type: 'ADMIN' });
    const removed = await createUser();
    const kept = await createUser();
    async function authRecords(userId: string, stateExpiry: Date) {
      const [login] = await db.insert(authSessions).values({ userId, tokenHash: uuidv7(), expiresAt: old }).returning();
      const [invitation] = await db.insert(customerInvitations).values({ userId, createdBy: admin.id,
        emailNormalized: userId === removed.id ? removed.emailNormalized : kept.emailNormalized,
        tokenHash: uuidv7(), encryptedToken: encrypt(randomToken()), expiresAt: old }).returning();
      const [state] = await db.insert(oauthStates).values({ userId, authSessionId: login!.id, invitationId: invitation!.id,
        provider: 'GOOGLE', intent: 'LOGIN', stateHash: uuidv7(), returnPath: '/', expiresAt: stateExpiry }).returning();
      return { login: login!, invitation: invitation!, state: state! };
    }
    const stale = await authRecords(removed.id, old);
    const referenced = await authRecords(kept.id, future);
    const key = uuidv7();
    await db.insert(requestKeys).values([{ actorId: removed.id, operation: 'old', key, requestHash: 'hash', status: 'COMPLETED', expiresAt: old },
      { actorId: removed.id, operation: 'new', key, requestHash: 'hash', status: 'COMPLETED', expiresAt: future }]);
    const bucket = uuidv7();
    await db.insert(rateLimits).values({ bucket, windowStart: old, updatedAt: old });
    const [event] = await db.insert(adminEvents).values({ type: 'TEST_OLD_EVENT', payload: { userId: removed.id }, createdAt: old }).returning();
    const counts = await cleanMetadata(db, current);
    expect(counts.oauthStatesDeleted).toBeGreaterThanOrEqual(1);
    expect(await db.select().from(oauthStates).where(eq(oauthStates.id, stale.state.id))).toHaveLength(0);
    expect(await db.select().from(customerInvitations).where(eq(customerInvitations.id, stale.invitation.id))).toHaveLength(0);
    expect(await db.select().from(authSessions).where(eq(authSessions.id, stale.login.id))).toHaveLength(0);
    expect(await db.select().from(customerInvitations).where(eq(customerInvitations.id, referenced.invitation.id))).toHaveLength(1);
    expect(await db.select().from(authSessions).where(eq(authSessions.id, referenced.login.id))).toHaveLength(1);
    expect(await db.select().from(requestKeys).where(and(eq(requestKeys.actorId, removed.id), eq(requestKeys.key, key)))).toHaveLength(1);
    expect(await db.select().from(rateLimits).where(eq(rateLimits.bucket, bucket))).toHaveLength(0);
    expect(await db.select().from(adminEvents).where(eq(adminEvents.id, event!.id))).toHaveLength(0);
    expect(await db.select().from(users).where(eq(users.id, removed.id))).toHaveLength(1);
  });
});

describe('receipt object journal cleanup', () => {
  it('retains failed deletes for retry and does not touch a fresh reservation', async () => {
    const stale = await reserve(`receipts/test/${uuidv7()}`);
    const fresh = await reserve(`receipts/test/${uuidv7()}`, future);
    const storage = { delete: vi.fn<(key: string) => Promise<void>>().mockRejectedValueOnce(new Error('synthetic storage failure')).mockResolvedValue(undefined) };
    expect((await cleanReceiptObjects(db, { storage, now: current })).uploadCleanupFailed).toBe(1);
    expect(await db.select().from(receiptObjectReservations).where(eq(receiptObjectReservations.id, stale.id))).toHaveLength(1);
    expect((await cleanReceiptObjects(db, { storage, now: current })).uploadsCleaned).toBe(1);
    expect(await db.select().from(receiptObjectReservations).where(eq(receiptObjectReservations.id, stale.id))).toHaveLength(0);
    expect(await db.select().from(receiptObjectReservations).where(eq(receiptObjectReservations.id, fresh.id))).toHaveLength(1);
    expect(storage.delete.mock.calls.map((call) => call[0])).toEqual([stale.storageKey, stale.storageKey]);
  });

  it('preserves committed receipts, deletes only unclaimed legacy objects, and leaves consumed rows alone', async () => {
    const customer = await createUser();
    const base = await createPurchaseWithVoucher(customer.id);
    const key = `receipts/${base.purchase.id}/${uuidv7()}`;
    const reservation = await reserve(key);
    const [receipt] = await db.insert(purchaseReceipts).values({ purchaseSessionId: base.purchase.id, version: 1,
      storageKey: key, detectedContentType: 'image/png', checksum: '0'.repeat(64), sizeBytes: 100, uploadedBy: customer.id }).returning();
    const [legacy] = await db.insert(receiptUploads).values({ userId: customer.id, purchaseSessionId: base.purchase.id,
      tmpStorageKey: `uploads/test/${uuidv7()}`, declaredContentType: 'image/png', expiresAt: old }).returning();
    const [consumed] = await db.insert(receiptUploads).values({ userId: customer.id, purchaseSessionId: base.purchase.id,
      tmpStorageKey: key, declaredContentType: 'image/png', expiresAt: old, consumedAt: old }).returning();
    uploadIds.push(legacy!.id, consumed!.id);
    const storage = { delete: vi.fn<(key: string) => Promise<void>>().mockResolvedValue(undefined) };
    await cleanReceiptObjects(db, { storage, now: current });
    expect(storage.delete.mock.calls.map((call) => call[0])).toEqual([legacy!.tmpStorageKey]);
    expect(await db.select().from(receiptObjectReservations).where(eq(receiptObjectReservations.id, reservation.id))).toHaveLength(0);
    expect(await db.select().from(purchaseReceipts).where(eq(purchaseReceipts.id, receipt!.id))).toHaveLength(1);
    expect(await db.select().from(receiptUploads).where(eq(receiptUploads.id, consumed!.id))).toHaveLength(1);
  });

  it('skips a reservation locked by a receipt transaction', async () => {
    const reservation = await reserve(`receipts/test/${uuidv7()}`);
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const transaction = db.transaction(async (tx) => {
      await tx.select().from(receiptObjectReservations).where(eq(receiptObjectReservations.id, reservation.id)).for('update');
      started(); await held;
    });
    await ready;
    const storage = { delete: vi.fn<(key: string) => Promise<void>>().mockResolvedValue(undefined) };
    try {
      expect((await cleanReceiptObjects(db, { storage, now: current })).uploadsCleaned).toBe(0);
      expect(storage.delete).not.toHaveBeenCalled();
    } finally { release(); await transaction; }
    expect((await cleanReceiptObjects(db, { storage, now: current })).uploadsCleaned).toBe(1);
  });

  it('reports disabled notifications while still performing maintenance without provider calls', async () => {
    const fixture = await session(current);
    const result = await runMaintenance(db, { sender: null, storage: { delete: vi.fn().mockResolvedValue(undefined) } });
    expect(result.notificationsDeferred).toBe(true);
    expect((await db.select().from(usageSessions).where(eq(usageSessions.id, fixture.session.id)))[0]!.status).toBe('EXPIRED');
    expect(result.sessionsExpired).toBeGreaterThanOrEqual(1);
  });
});
