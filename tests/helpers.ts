import { v7 as uuidv7 } from 'uuid';
import { getDb } from '../src/db/client.js';
import { plans, purchaseSessions, users, vouchers } from '../src/db/schema/index.js';
import { createAuthSession, SESSION_COOKIE } from '../src/modules/auth/session.js';
import { CSRF_COOKIE, csrfToken } from '../src/modules/auth/csrf.js';
import type { PlanSnapshot } from '../src/types/snapshots.js';

export async function createUser(overrides: Partial<typeof users.$inferInsert> = {}) {
  const email = `${uuidv7()}@test.local`;
  const [user] = await getDb()
    .insert(users)
    .values({ email, emailNormalized: email, name: 'Test User', ...overrides })
    .returning();
  return user!;
}

export async function loginCookie(userId: string) {
  const { token } = await createAuthSession(getDb(), userId);
  return `${SESSION_COOKIE}=${token}`;
}

export async function loginHeaders(userId: string) {
  const { token } = await createAuthSession(getDb(), userId);
  const csrf = csrfToken(token);
  return {
    Cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
    Origin: 'http://localhost:3000',
    'X-CSRF-Token': csrf,
  };
}

export async function createPlan() {
  const title = `Plan ${uuidv7()}`;
  const [plan] = await getDb()
    .insert(plans)
    .values({
      title,
      normalizedTitle: title.toLowerCase(),
      icon: 'clock',
      color: '#000000',
      priceKobo: 100_000,
      durationValue: 4,
      durationUnit: 'HOURS',
    })
    .returning();
  return plan!;
}

export async function createPurchaseWithVoucher(userId: string) {
  const plan = await createPlan();
  const snapshot: PlanSnapshot = {
    planId: plan.id,
    title: plan.title,
    icon: plan.icon,
    color: plan.color,
    priceKobo: plan.priceKobo,
    currency: 'NGN',
    durationValue: 4,
    durationUnit: 'HOURS',
    dayCountingMode: null,
    perks: [],
  };
  const ref = `MGT-${uuidv7().slice(-8)}`;
  const [purchase] = await getDb()
    .insert(purchaseSessions)
    .values({
      userId,
      planId: plan.id,
      planSnapshot: snapshot,
      paymentReference: ref,
      expectedAmountKobo: plan.priceKobo,
      status: 'PENDING_VERIFICATION',
      paymentInstructionSnapshot: {
        destinationId: 'primary',
        bankName: 'B',
        accountName: 'A',
        accountNumber: '0',
        paymentReference: ref,
        amountKobo: plan.priceKobo,
        currency: 'NGN',
      },
    })
    .returning();
  const [voucher] = await getDb()
    .insert(vouchers)
    .values({
      purchaseSessionId: purchase!.id,
      userId,
      codeHash: uuidv7(),
      encryptedCode: 'x',
      codeHint: 'ABCD',
    })
    .returning();
  return { plan, snapshot, purchase: purchase!, voucher: voucher! };
}
