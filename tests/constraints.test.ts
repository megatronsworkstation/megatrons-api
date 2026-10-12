import { v7 as uuidv7 } from 'uuid';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../src/db/client.js';
import { checkIns, plans, purchaseSessions, usageSessions } from '../src/db/schema/index.js';
import { uniqueViolation } from '../src/lib/errors.js';
import { createPurchaseWithVoucher, createUser } from './helpers.js';

afterAll(closeDb);

/** Database-level guarantees from §10.1. */
async function violation(p: Promise<unknown>) {
  try {
    await p;
    return undefined;
  } catch (err) {
    return uniqueViolation(err);
  }
}

describe('database constraints', () => {
  it('allows one ACTIVE usage session per user, but any number of ended ones', async () => {
    const db = getDb();
    const user = await createUser();
    const a = await createPurchaseWithVoucher(user.id);
    const b = await createPurchaseWithVoucher(user.id);
    const base = { userId: user.id, startedAt: new Date(), startBusinessDate: '2026-10-02' };

    const [first] = await db
      .insert(usageSessions)
      .values({
        ...base,
        voucherId: a.voucher.id,
        purchaseSessionId: a.purchase.id,
        planSnapshot: a.snapshot,
      })
      .returning();
    const second = db
      .insert(usageSessions)
      .values({
        ...base,
        voucherId: b.voucher.id,
        purchaseSessionId: b.purchase.id,
        planSnapshot: b.snapshot,
      });
    expect(await violation(second)).toBe('usage_sessions_one_active_per_user_uq');

    // Expiring the first (as activation does for stale sessions) frees the slot.
    await db
      .update(usageSessions)
      .set({ status: 'EXPIRED' })
      .where(eq(usageSessions.id, first!.id));
    await expect(
      db
        .insert(usageSessions)
        .values({
          ...base,
          voucherId: b.voucher.id,
          purchaseSessionId: b.purchase.id,
          planSnapshot: b.snapshot,
        }),
    ).resolves.toBeDefined();
  });

  it('allows one check-in per session per WAT date', async () => {
    const db = getDb();
    const user = await createUser();
    const { voucher, purchase, snapshot } = await createPurchaseWithVoucher(user.id);
    const [session] = await db
      .insert(usageSessions)
      .values({
        userId: user.id,
        voucherId: voucher.id,
        purchaseSessionId: purchase.id,
        planSnapshot: snapshot,
        startedAt: new Date(),
        startBusinessDate: '2026-10-02',
      })
      .returning();
    const row = {
      usageSessionId: session!.id,
      businessDate: '2026-10-02',
      checkedInAt: new Date(),
      checkedInBy: user.id,
      accessEndsAt: new Date(),
      closingAt: new Date(),
    };
    await db.insert(checkIns).values(row);
    expect(await violation(db.insert(checkIns).values(row))).toBe('check_ins_session_date_uq');
  });

  it('allows verified incoming bank payment references across purchases in multi-item checkout', async () => {
    const db = getDb();
    const user = await createUser();
    const a = await createPurchaseWithVoucher(user.id);
    const b = await createPurchaseWithVoucher(user.id);
    const verified = {
      status: 'VERIFIED' as const,
      verifiedPaymentDestinationId: 'primary',
      verifiedPaymentReference: 'TXN-123',
      verifiedAmountKobo: 100_000,
    };
    await db.update(purchaseSessions).set(verified).where(eq(purchaseSessions.id, a.purchase.id));
    await expect(
      db.update(purchaseSessions).set(verified).where(eq(purchaseSessions.id, b.purchase.id)),
    ).resolves.toBeDefined();
  });

  it('keeps active plan titles unique but allows reuse after archiving', async () => {
    const db = getDb();
    const uid = uuidv7().slice(0, 8);
    const values = {
      title: `Dup ${uid}`,
      normalizedTitle: `dup-${uid}`,
      icon: 'clock',
      color: '#000000',
      priceKobo: 1,
      durationValue: 1,
      durationUnit: 'HOURS' as const,
    };
    const [p] = await db.insert(plans).values(values).returning();
    expect(await violation(db.insert(plans).values(values))).toBe('plans_active_title_uq');
    await db.update(plans).set({ status: 'ARCHIVED' }).where(eq(plans.id, p!.id));
    await expect(db.insert(plans).values(values)).resolves.toBeDefined();
  });

  it('rejects multi-day plans without a day-counting mode', async () => {
    await expect(
      getDb()
        .insert(plans)
        .values({
          title: 'Bad',
          normalizedTitle: 'bad-plan-test',
          icon: 'clock',
          color: '#000000',
          priceKobo: 1,
          durationValue: 7,
          durationUnit: 'DAYS',
        }),
    ).rejects.toThrow();
  });
});
