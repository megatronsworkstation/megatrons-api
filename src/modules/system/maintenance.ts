import { and, eq, isNull, lt, lte, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import {
  adminEvents,
  authHandovers,
  authSessions,
  customerEvents,
  oauthStates,
  pendingEmailChanges,
  rateLimits,
  receiptObjects,
  receiptUploads,
  purchaseReceipts,
  requestKeys,
  usageSessions,
} from '../../db/schema/index.js';
import { receiptStorage } from '../../lib/storage.js';
import { emitAdminEvent, emitCustomerEvent } from '../../lib/events.js';
import { drainNotifications } from '../notifications/service.js';

export async function runMaintenance() {
  const db = getDb(),
    now = new Date();
  let sessionsExpired = 0,
    uploadsCleaned = 0,
    uploadCleanupFailed = 0;
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(usageSessions)
      .where(and(eq(usageSessions.status, 'ACTIVE'), lte(usageSessions.expiresAt, now)))
      .limit(100)
      .for('update', { skipLocked: true });
    for (const s of rows) {
      await tx.update(usageSessions).set({ status: 'EXPIRED' }).where(eq(usageSessions.id, s.id));
      await emitAdminEvent(tx, 'SESSION_EXPIRED', { usageSessionId: s.id, userId: s.userId });
      await emitCustomerEvent(tx, {
        userId: s.userId,
        type: 'SESSION_EXPIRED',
        payload: { sessionId: s.id, status: 'EXPIRED' },
      });
      sessionsExpired++;
    }
  });
  const deleted = await db
    .delete(requestKeys)
    .where(lte(requestKeys.expiresAt, now))
    .returning({ key: requestKeys.key });
  await db.delete(oauthStates).where(lte(oauthStates.expiresAt, now));
  await db.delete(authSessions).where(lte(authSessions.expiresAt, now));
  await db.delete(pendingEmailChanges).where(lte(pendingEmailChanges.expiresAt, now));
  await db.delete(authHandovers).where(lte(authHandovers.expiresAt, now));
  await db
    .delete(rateLimits)
    .where(lt(rateLimits.windowStart, new Date(now.getTime() - 86_400_000)));
  await db
    .delete(adminEvents)
    .where(lt(adminEvents.createdAt, new Date(now.getTime() - 7 * 86_400_000)));
  await db
    .delete(customerEvents)
    .where(lt(customerEvents.createdAt, new Date(now.getTime() - 7 * 86_400_000)));
  const candidates = await db
    .select()
    .from(receiptObjects)
    .where(lte(receiptObjects.expiresAt, now))
    .limit(100);
  const cleanupDeadline = Date.now() + 20_000;
  for (const candidate of candidates) {
    if (Date.now() >= cleanupDeadline) break;
    try {
      uploadsCleaned += await db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(receiptObjects)
          .where(eq(receiptObjects.storageKey, candidate.storageKey))
          .for('update', { skipLocked: true });
        if (!row || row.expiresAt > now) return 0;
        const [receipt] = await tx
          .select()
          .from(purchaseReceipts)
          .where(eq(purchaseReceipts.storageKey, row.storageKey))
          .limit(1);
        if (!receipt) await receiptStorage.delete(row.storageKey);
        await tx.delete(receiptObjects).where(eq(receiptObjects.storageKey, row.storageKey));
        return 1;
      });
    } catch {
      uploadCleanupFailed++;
    }
  }
  const legacy = await db
    .select()
    .from(receiptUploads)
    .where(and(lte(receiptUploads.expiresAt, now), isNull(receiptUploads.consumedAt)))
    .limit(100);
  for (const row of legacy) {
    await db
      .insert(receiptObjects)
      .values({ storageKey: row.tmpStorageKey, expiresAt: now })
      .onConflictDoNothing();
    await db.delete(receiptUploads).where(eq(receiptUploads.id, row.id));
  }
  return {
    ...(await drainNotifications()),
    sessionsExpired,
    requestKeysDeleted: deleted.length,
    uploadsCleaned,
    uploadCleanupFailed,
  };
}
