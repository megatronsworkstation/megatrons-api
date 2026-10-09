import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { config } from '../src/config/index.js';
import { closeDb, getDb } from '../src/db/client.js';
import { authAccounts, checkIns, customerInvitations, notificationJobs, purchaseSessions, usageSessions, users, vouchers } from '../src/db/schema/index.js';
import { encrypt, keyedHash, randomToken } from '../src/lib/crypto.js';
import { MailError, type NotificationSender, type TransactionalEmail } from '../src/modules/notifications/plunk.js';
import { claimNotification, deliverNotification, drainNotifications } from '../src/modules/notifications/worker.js';
import { createPurchaseWithVoucher, createUser } from './helpers.js';

const db = getDb();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-10-02T09:00:00Z')); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
afterAll(closeDb);
const mailer = () => ({ send: vi.fn<NotificationSender['send']>().mockResolvedValue({ providerId: 'mock-id', alreadyAccepted: false }) });
async function job(user: typeof users.$inferSelect, type: typeof notificationJobs.$inferInsert['type'], recordId: string) {
  const [row] = await db.insert(notificationJobs).values({ type, recordId, userId: user.id, toEmail: user.email,
    eventKey: `notification-test:${uuidv7()}`, nextAttemptAt: new Date(), payload: { recordId } }).returning();
  return row!;
}
async function voucherFixture() {
  const user = await createUser({ name: 'Ada' });
  const base = await createPurchaseWithVoucher(user.id);
  const code = 'MGV-TEST-PRIVATE';
  await db.update(vouchers).set({ encryptedCode: encrypt(code) }).where(eq(vouchers.id, base.voucher.id));
  const queued = await job(user, 'VOUCHER_ISSUED', base.voucher.id);
  return { user, ...base, code, queued };
}
async function invitationFixture() {
  const user = await createUser();
  const admin = await createUser({ type: 'ADMIN' });
  const token = randomToken();
  const [invitation] = await db.insert(customerInvitations).values({ userId: user.id, emailNormalized: user.emailNormalized,
    tokenHash: keyedHash('customer-invitation', token), encryptedToken: encrypt(token), createdBy: admin.id,
    expiresAt: new Date(Date.now() + 86_400_000) }).returning();
  return { user, invitation: invitation!, token, queued: await job(user, 'ACCOUNT_INVITATION', invitation!.id) };
}
async function saved(id: string) { return (await db.select().from(notificationJobs).where(eq(notificationJobs.id, id)))[0]!; }

describe('notification leases and retries', () => {
  it('concurrent workers accept one logical job and keep plaintext voucher data out of the outbox', async () => {
    const fixture = await voucherFixture();
    const sender = mailer();
    const results = await Promise.all([drainNotifications(db, { sender, ids: [fixture.queued.id] }),
      drainNotifications(db, { sender, ids: [fixture.queued.id] })]);
    expect(results.reduce((sum, result) => sum + result.notificationsSent, 0)).toBe(1);
    expect(sender.send).toHaveBeenCalledOnce();
    expect(sender.send.mock.calls[0]![0].html).toContain(fixture.code);
    expect(sender.send.mock.calls[0]![0].html).toContain('requires verification');
    const row = await saved(fixture.queued.id);
    expect(row).toMatchObject({ status: 'SENT', attemptCount: 1, lockedUntil: null, leaseToken: null, lastError: null, providerMessageId: 'mock-id' });
    expect(JSON.stringify(row)).not.toContain(fixture.code);
  });

  it('recovers an expired claim and fences a late completion from the previous lease', async () => {
    const fixture = await voucherFixture();
    const first = (await claimNotification(db, new Date(), [fixture.queued.id]))!;
    vi.setSystemTime(new Date(Date.now() + (config.jobs.leaseSeconds + 1) * 1000));
    const second = (await claimNotification(db, new Date(), [fixture.queued.id]))!;
    expect(second.leaseToken).not.toBe(first.leaseToken);
    const sender = mailer();
    expect(await deliverNotification(db, first, sender)).toBe('lease-lost');
    expect(sender.send).not.toHaveBeenCalled();
    expect(await deliverNotification(db, second, sender)).toBe('sent');
    expect((await saved(fixture.queued.id)).attemptCount).toBe(2);
  });

  it('respects due time and Retry-After, preserves the event key, and records only safe errors', async () => {
    const fixture = await voucherFixture();
    const sender = mailer();
    sender.send.mockRejectedValueOnce(new MailError('MAIL_RATE_LIMITED', true, 180));
    expect((await drainNotifications(db, { sender, ids: [fixture.queued.id] })).notificationsRetried).toBe(1);
    const retry = await saved(fixture.queued.id);
    expect(retry).toMatchObject({ status: 'PENDING', attemptCount: 1, lastError: 'MAIL_RATE_LIMITED', leaseToken: null });
    expect(retry.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(Date.now() + 180_000);
    expect((await drainNotifications(db, { sender, ids: [retry.id] })).notificationsSent).toBe(0);
    vi.setSystemTime(retry.nextAttemptAt);
    expect((await drainNotifications(db, { sender, ids: [retry.id] })).notificationsSent).toBe(1);
    expect(sender.send.mock.calls.map((call) => call[1])).toEqual([fixture.queued.eventKey, fixture.queued.eventKey]);
    const another = await voucherFixture();
    sender.send.mockRejectedValueOnce(new Error('secret voucher + provider response'));
    await drainNotifications(db, { sender, ids: [another.queued.id] });
    expect((await saved(another.queued.id)).lastError).toBe('MAIL_ACCEPTANCE_UNKNOWN');
  });

  it('stops before provider-key expiry and after the attempt cap, and defers unconfigured delivery without claiming', async () => {
    const fixture = await voucherFixture();
    const sender = mailer();
    expect((await drainNotifications(db, { sender: null, ids: [fixture.queued.id] })).notificationsDeferred).toBe(true);
    expect((await saved(fixture.queued.id)).attemptCount).toBe(0);
    await db.update(notificationJobs).set({ firstAttemptAt: new Date(Date.now() - 24 * 3_600_000), attemptCount: 1 }).where(eq(notificationJobs.id, fixture.queued.id));
    await drainNotifications(db, { sender, ids: [fixture.queued.id] });
    expect(await saved(fixture.queued.id)).toMatchObject({ status: 'FAILED', lastError: 'MAIL_RETRY_WINDOW_EXHAUSTED' });
    const another = await voucherFixture();
    await db.update(notificationJobs).set({ firstAttemptAt: new Date(), attemptCount: config.jobs.maxAttempts }).where(eq(notificationJobs.id, another.queued.id));
    await drainNotifications(db, { sender, ids: [another.queued.id] });
    expect((await saved(another.queued.id)).status).toBe('FAILED');
    expect(sender.send).not.toHaveBeenCalled();
  });
});

describe('delivery-time record validity', () => {
  it('renders Google invitation tokens only into the fragment link and skips replaced, claimed, expired or linked invitations', async () => {
    const valid = await invitationFixture();
    const sender = mailer();
    await drainNotifications(db, { sender, ids: [valid.queued.id] });
    expect(sender.send.mock.calls[0]![0].html).toContain(`/invite#token=${valid.token}`);
    expect(JSON.stringify(await saved(valid.queued.id))).not.toContain(valid.token);
    for (const state of ['revoked', 'claimed', 'expired', 'linked'] as const) {
      const fixture = await invitationFixture();
      if (state === 'linked') await db.insert(authAccounts).values({ userId: fixture.user.id, provider: 'GOOGLE', providerAccountId: uuidv7() });
      else await db.update(customerInvitations).set(state === 'revoked' ? { revokedAt: new Date() }
        : state === 'claimed' ? { claimedAt: new Date() } : { expiresAt: new Date(Date.now() - 1) }).where(eq(customerInvitations.id, fixture.invitation.id));
      expect((await drainNotifications(db, { sender, ids: [fixture.queued.id] })).notificationsSkipped).toBe(1);
      expect((await saved(fixture.queued.id)).status).toBe('SKIPPED');
    }
    expect(sender.send).toHaveBeenCalledOnce();
  });

  it('skips inactive/admin recipients, mismatched addresses, unusable vouchers and removed login templates', async () => {
    const sender = mailer();
    for (const state of ['inactive', 'admin', 'address', 'redeemed', 'rejected', 'legacy'] as const) {
      const fixture = await voucherFixture();
      if (state === 'inactive') await db.update(users).set({ status: 'SUSPENDED' }).where(eq(users.id, fixture.user.id));
      if (state === 'admin') await db.update(users).set({ type: 'ADMIN' }).where(eq(users.id, fixture.user.id));
      if (state === 'address') await db.update(notificationJobs).set({ toEmail: 'someone-else@example.com' }).where(eq(notificationJobs.id, fixture.queued.id));
      if (state === 'redeemed') await db.update(vouchers).set({ status: 'REDEEMED' }).where(eq(vouchers.id, fixture.voucher.id));
      if (state === 'rejected') await db.update(purchaseSessions).set({ status: 'REJECTED' }).where(eq(purchaseSessions.id, fixture.purchase.id));
      if (state === 'legacy') await db.update(notificationJobs).set({ type: 'LOGIN_CHALLENGE' }).where(eq(notificationJobs.id, fixture.queued.id));
      expect((await drainNotifications(db, { sender, ids: [fixture.queued.id] })).notificationsSkipped).toBe(1);
    }
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('uses committed rejection, revocation and activation facts instead of injected payload text', async () => {
    const sender = mailer();
    const rejected = await voucherFixture();
    await db.update(purchaseSessions).set({ status: 'REJECTED', reviewReason: 'Bank transfer not found' }).where(eq(purchaseSessions.id, rejected.purchase.id));
    const rejection = await job(rejected.user, 'PURCHASE_REJECTED', rejected.purchase.id);
    await db.update(notificationJobs).set({ payload: { reason: 'INJECTED' } }).where(eq(notificationJobs.id, rejection.id));
    await drainNotifications(db, { sender, ids: [rejection.id] });
    const revoked = await voucherFixture();
    await db.update(purchaseSessions).set({ status: 'CANCELLED' }).where(eq(purchaseSessions.id, revoked.purchase.id));
    await db.update(vouchers).set({ status: 'REVOKED', revocationReason: 'Duplicate order' }).where(eq(vouchers.id, revoked.voucher.id));
    await drainNotifications(db, { sender, ids: [(await job(revoked.user, 'VOUCHER_REVOKED', revoked.voucher.id)).id] });
    const active = await voucherFixture();
    const admin = await createUser({ type: 'ADMIN' });
    await db.update(purchaseSessions).set({ status: 'VERIFIED' }).where(eq(purchaseSessions.id, active.purchase.id));
    await db.update(vouchers).set({ status: 'REDEEMED' }).where(eq(vouchers.id, active.voucher.id));
    const expiry = new Date(Date.now() + 3_600_000);
    const [session] = await db.insert(usageSessions).values({ userId: active.user.id, voucherId: active.voucher.id,
      purchaseSessionId: active.purchase.id, planSnapshot: active.snapshot, startedAt: new Date(), startBusinessDate: '2026-10-02', expiresAt: expiry }).returning();
    await db.insert(checkIns).values({ usageSessionId: session!.id, checkedInBy: admin.id, businessDate: '2026-10-02',
      checkedInAt: new Date(), accessEndsAt: expiry, closingAt: expiry });
    const activation = await job(active.user, 'SESSION_ACTIVATED', session!.id);
    await drainNotifications(db, { sender, ids: [activation.id] });
    const messages = sender.send.mock.calls.map((call) => call[0] as TransactionalEmail);
    expect(messages).toHaveLength(3);
    expect(messages[0]!.html).toContain('Bank transfer not found');
    expect(messages[0]!.html).not.toContain('INJECTED');
    expect(messages[1]!.html).toContain('Duplicate order');
    expect(messages[2]!.html).toContain('11:00 WAT');
  });

  it('holds the customer lock through the provider request so a status change cannot overtake validation', async () => {
    const fixture = await voucherFixture();
    const claimed = (await claimNotification(db, new Date(), [fixture.queued.id]))!;
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const sender: NotificationSender = { send: async () => { started(); await held; return { providerId: 'mock-id', alreadyAccepted: false }; } };
    const delivery = deliverNotification(db, claimed, sender);
    await ready;
    try {
      await expect(db.transaction(async (tx) => {
        await tx.execute(sql`select id from ${users} where ${users.id} = ${fixture.user.id} for no key update nowait`);
      })).rejects.toMatchObject({ cause: { code: '55P03' } });
    } finally { release(); await delivery; }
    expect(await delivery).toBe('sent');
    await db.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, fixture.user.id)).for('no key update');
      await tx.update(users).set({ status: 'SUSPENDED' }).where(eq(users.id, fixture.user.id));
    });
    expect((await db.select().from(users).where(eq(users.id, fixture.user.id)))[0]!.status).toBe('SUSPENDED');
  });
});
