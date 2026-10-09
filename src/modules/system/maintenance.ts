import { and, asc, eq, isNull, lte, sql, type SQL } from 'drizzle-orm';
import type { AnyPgTable } from 'drizzle-orm/pg-core';
import { config } from '../../config/index.js';
import type { Db } from '../../db/client.js';
import { adminEvents, authSessions, customerInvitations, emailVerifications, oauthStates, purchaseReceipts,
  rateLimits, receiptObjectReservations, receiptUploads, requestKeys, usageSessions, users } from '../../db/schema/index.js';
import { logger } from '../../lib/logger.js';
import { receiptStorage } from '../../lib/storage.js';
import { emitAdminEvent } from '../admin/events.js';
import { drainNotifications } from '../notifications/worker.js';
import type { NotificationSender } from '../notifications/plunk.js';

/** Each invocation does bounded work; locked/in-flight rows remain for the next run. */
async function prune(db: Db, table: AnyPgTable, condition: SQL, limit: number) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '5s'`);
    const result = await tx.execute(sql`with candidates as (
      select ctid from ${table} where ${condition} limit ${limit} for update skip locked
    ) delete from ${table} where ctid in (select ctid from candidates) returning 1`);
    return result.rowCount ?? 0;
  });
}

export async function cleanMetadata(db: Db, now = new Date()) {
  const batch = config.jobs.batchSize * 5;
  const dayAgo = new Date(now.getTime() - 86_400_000);
  const authCutoff = new Date(now.getTime() - config.jobs.authRetentionDays * 86_400_000);
  // FK order matters: OAuth states can reference both invitations and auth sessions.
  const oauthStatesDeleted = await prune(db, oauthStates, sql`${oauthStates.expiresAt} <= ${dayAgo}`, batch);
  const invitationsDeleted = await prune(db, customerInvitations, sql`${customerInvitations.expiresAt} <= ${authCutoff}
    and not exists(select 1 from ${oauthStates} where ${oauthStates.invitationId} = ${customerInvitations.id})`, batch);
  const authSessionsDeleted = await prune(db, authSessions, sql`(${authSessions.expiresAt} <= ${authCutoff} or ${authSessions.revokedAt} <= ${authCutoff})
    and not exists(select 1 from ${oauthStates} where ${oauthStates.authSessionId} = ${authSessions.id})`, batch);
  const requestKeysDeleted = await prune(db, requestKeys, sql`${requestKeys.expiresAt} <= ${now}`, batch);
  const rateLimitsDeleted = await prune(db, rateLimits, sql`${rateLimits.windowStart} <= ${dayAgo} and ${rateLimits.updatedAt} <= ${dayAgo}`, batch);
  const emailVerificationsDeleted = await prune(db, emailVerifications, sql`${emailVerifications.checkedAt} <= ${authCutoff}`, batch);
  const eventCutoff = new Date(now.getTime() - config.jobs.adminEventRetentionDays * 86_400_000);
  const adminEventsDeleted = await prune(db, adminEvents, sql`${adminEvents.createdAt} <= ${eventCutoff}
    and ${adminEvents.txId} < (pg_snapshot_xmin(pg_current_snapshot())::text)::bigint`, batch);
  return { oauthStatesDeleted, invitationsDeleted, authSessionsDeleted, requestKeysDeleted,
    rateLimitsDeleted, emailVerificationsDeleted, adminEventsDeleted };
}

export async function expireSessions(db: Db, now = new Date(), deadline = Date.now() + 10_000) {
  const candidates = await db.select({ id: usageSessions.id, userId: usageSessions.userId }).from(usageSessions)
    .where(and(eq(usageSessions.status, 'ACTIVE'), lte(usageSessions.expiresAt, now)))
    .orderBy(asc(usageSessions.expiresAt), asc(usageSessions.id)).limit(config.jobs.batchSize);
  let count = 0;
  for (const candidate of candidates) {
    if (Date.now() >= deadline) break;
    count += await db.transaction(async (tx) => {
      await tx.execute(sql`set local statement_timeout = '5s'`);
      const [customer] = await tx.select({ id: users.id }).from(users).where(eq(users.id, candidate.userId))
        .for('no key update', { skipLocked: true });
      if (!customer) return 0;
      const [session] = await tx.select().from(usageSessions).where(and(eq(usageSessions.id, candidate.id),
        eq(usageSessions.status, 'ACTIVE'), lte(usageSessions.expiresAt, now))).for('update', { skipLocked: true });
      if (!session) return 0;
      await tx.update(usageSessions).set({ status: 'EXPIRED' }).where(eq(usageSessions.id, session.id));
      await emitAdminEvent(tx, 'SESSION_EXPIRED', { usageSessionId: session.id, userId: session.userId });
      return 1;
    });
  }
  return count;
}

export interface ReceiptCleanupStorage { delete(key: string): Promise<void> }
export async function cleanReceiptObjects(db: Db, options: { storage?: ReceiptCleanupStorage; budgetMs?: number; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const deadline = Date.now() + (options.budgetMs ?? 20_000);
  const counts = { uploadsCleaned: 0, uploadCleanupFailed: 0 };
  // Legacy direct uploads and new multipart reservations both retain their exact key.
  const reservations = await db.select({ id: receiptObjectReservations.id }).from(receiptObjectReservations)
    .where(lte(receiptObjectReservations.expiresAt, now)).orderBy(asc(receiptObjectReservations.expiresAt)).limit(config.jobs.batchSize);
  const legacy = await db.select({ id: receiptUploads.id }).from(receiptUploads)
    .where(and(isNull(receiptUploads.consumedAt), lte(receiptUploads.expiresAt, now)))
    .orderBy(asc(receiptUploads.expiresAt)).limit(config.jobs.batchSize);
  const candidates = [...reservations.map((row) => ({ ...row, legacy: false })), ...legacy.map((row) => ({ ...row, legacy: true }))];
  for (const candidate of candidates) {
    if (Date.now() + 15_000 > deadline) break;
    try {
      const cleaned = await db.transaction(async (tx) => {
        await tx.execute(sql`set local statement_timeout = '5s'`);
        const [row] = candidate.legacy
          ? await tx.select({ id: receiptUploads.id, key: receiptUploads.tmpStorageKey }).from(receiptUploads)
            .where(and(eq(receiptUploads.id, candidate.id), isNull(receiptUploads.consumedAt), lte(receiptUploads.expiresAt, now)))
            .for('update', { skipLocked: true })
          : await tx.select({ id: receiptObjectReservations.id, key: receiptObjectReservations.storageKey }).from(receiptObjectReservations)
            .where(and(eq(receiptObjectReservations.id, candidate.id), lte(receiptObjectReservations.expiresAt, now)))
            .for('update', { skipLocked: true });
        if (!row) return false;
        const key = row.key;
        const [referenced] = await tx.select({ id: purchaseReceipts.id }).from(purchaseReceipts).where(eq(purchaseReceipts.storageKey, key)).limit(1);
        // Never DELETE a committed receipt. Do not infer ownership from filenames or storage listings.
        if (!referenced) await (options.storage ?? receiptStorage()).delete(key);
        if (candidate.legacy) await tx.delete(receiptUploads).where(eq(receiptUploads.id, row.id));
        else await tx.delete(receiptObjectReservations).where(eq(receiptObjectReservations.id, row.id));
        return true;
      });
      if (cleaned) counts.uploadsCleaned++;
    } catch {
      counts.uploadCleanupFailed++;
      logger.error({ reservationId: candidate.id }, 'Receipt object cleanup failed; journal retained for retry');
    }
  }
  return counts;
}

export async function runMaintenance(db: Db, options: { sender?: NotificationSender | null; storage?: ReceiptCleanupStorage } = {}) {
  const deadline = Date.now() + 55_000;
  const sessionsExpired = await expireSessions(db);
  const metadata = await cleanMetadata(db);
  const uploads = await cleanReceiptObjects(db, { storage: options.storage, budgetMs: Math.max(0, Math.min(20_000, deadline - Date.now())) });
  const notifications = await drainNotifications(db, { sender: options.sender, budgetMs: Math.max(0, Math.min(25_000, deadline - Date.now())) });
  return { ...notifications, ...metadata, ...uploads, sessionsExpired };
}
