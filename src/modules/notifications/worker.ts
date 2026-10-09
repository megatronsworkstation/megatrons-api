import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { config } from '../../config/index.js';
import type { Db } from '../../db/client.js';
import { notificationJobs } from '../../db/schema/index.js';
import { logger } from '../../lib/logger.js';
import { MailError, notificationSender, type NotificationSender } from './plunk.js';
import { ObsoleteNotification, prepareNotification } from './prepare.js';

type Job = typeof notificationJobs.$inferSelect;
export type DeliveryResult = 'sent' | 'retry' | 'failed' | 'skipped' | 'lease-lost';
const owned = (job: Job) => and(eq(notificationJobs.id, job.id), eq(notificationJobs.status, 'PENDING'), eq(notificationJobs.leaseToken, job.leaseToken!));
const retryDeadline = (job: Job) => job.firstAttemptAt!.getTime() + config.jobs.retryWindowHours * 3_600_000;

/** Short claim transaction; SKIP LOCKED lets simultaneous invocations share a queue. */
export async function claimNotification(db: Db, now = new Date(), ids?: string[]): Promise<Job | null> {
  if (ids?.length === 0) return null;
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '5s'`);
    const [job] = await tx.select().from(notificationJobs).where(and(eq(notificationJobs.status, 'PENDING'),
      lte(notificationJobs.nextAttemptAt, now), or(isNull(notificationJobs.lockedUntil), lte(notificationJobs.lockedUntil, now)),
      ids ? or(...ids.map((id) => eq(notificationJobs.id, id))) : undefined))
      .orderBy(asc(notificationJobs.nextAttemptAt), asc(notificationJobs.id)).limit(1).for('update', { skipLocked: true });
    if (!job) return null;
    const [claimed] = await tx.update(notificationJobs).set({ attemptCount: job.attemptCount + 1,
      firstAttemptAt: job.firstAttemptAt ?? now, leaseToken: uuidv7(),
      lockedUntil: new Date(now.getTime() + config.jobs.leaseSeconds * 1000) }).where(eq(notificationJobs.id, job.id)).returning();
    return claimed!;
  });
}

/** No user-facing error or provider body can enter lastError. */
export async function deliverNotification(db: Db, job: Job, sender: NotificationSender): Promise<DeliveryResult> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(sql`set local statement_timeout = '5s'`);
    // Lock business records before the outbox row, matching business writers.
    let prepared: Awaited<ReturnType<typeof prepareNotification>> | undefined;
    let preparationError: unknown;
    try { prepared = await prepareNotification(tx, job, new Date()); }
    catch (error) { preparationError = error; }
    const [current] = await tx.select().from(notificationJobs).where(owned(job)).for('update');
    const now = new Date();
    if (!current || !current.lockedUntil || current.lockedUntil <= now) return 'lease-lost';
    const finish = async (result: DeliveryResult, patch: Partial<typeof notificationJobs.$inferInsert>) => {
      await tx.update(notificationJobs).set({ ...patch, leaseToken: null, lockedUntil: null }).where(owned(job));
      return result;
    };
    if (preparationError instanceof ObsoleteNotification) {
      return finish('skipped', { status: 'SKIPPED', lastError: preparationError.code });
    }
    if (preparationError || !prepared) return finish('failed', { status: 'FAILED', lastError: 'NOTIFICATION_RENDER_FAILED' });
    if (prepared.validUntil && prepared.validUntil.getTime() <= now.getTime() + 10_000) {
      return finish('skipped', { status: 'SKIPPED', lastError: 'NOTIFICATION_VALIDITY_ENDED' });
    }
    if (current.attemptCount > config.jobs.maxAttempts || now.getTime() + 10_000 >= retryDeadline(current)) {
      return finish('failed', { status: 'FAILED', lastError: 'MAIL_RETRY_WINDOW_EXHAUSTED' });
    }
    try {
      // The bounded request holds customer/record locks so revocation cannot overtake validation.
      // SENT means accepted by Plunk, not proven delivery to the recipient's inbox.
      const acceptance = await sender.send(prepared.email, current.eventKey);
      return finish('sent', { status: 'SENT', sentAt: new Date(), providerMessageId: acceptance.providerId, lastError: null });
    } catch (error) {
      const safe = error instanceof MailError ? error : new MailError('MAIL_ACCEPTANCE_UNKNOWN', true);
      const delay = Math.max(safe.retryAfterSeconds, Math.min(3600, config.jobs.retryBaseSeconds * 2 ** (current.attemptCount - 1)));
      const nextAttemptAt = new Date(Date.now() + delay * 1000);
      if (!safe.retryable || current.attemptCount >= config.jobs.maxAttempts || nextAttemptAt.getTime() + 10_000 >= retryDeadline(current)) {
        return finish('failed', { status: 'FAILED', lastError: safe.code });
      }
      return finish('retry', { status: 'PENDING', nextAttemptAt, lastError: safe.code });
    }
  });
}

export async function drainNotifications(db: Db, options: { sender?: NotificationSender | null;
  ids?: string[]; limit?: number; budgetMs?: number } = {}) {
  const counts = { notificationsSent: 0, notificationsFailed: 0, notificationsSkipped: 0,
    notificationsRetried: 0, notificationsDeferred: false };
  const sender = options.sender === undefined ? notificationSender() : options.sender;
  if (!sender) return { ...counts, notificationsDeferred: true };
  const deadline = Date.now() + (options.budgetMs ?? 25_000);
  const limit = Math.min(options.limit ?? config.jobs.batchSize, config.jobs.batchSize);
  for (let index = 0; index < limit && Date.now() + 10_000 < deadline; index++) {
    const job = await claimNotification(db, new Date(), options.ids);
    if (!job) break;
    try {
      const outcome = await deliverNotification(db, job, sender);
      if (outcome === 'sent') counts.notificationsSent++;
      else if (outcome === 'failed') counts.notificationsFailed++;
      else if (outcome === 'skipped') counts.notificationsSkipped++;
      else if (outcome === 'retry') counts.notificationsRetried++;
    } catch {
      // Leave the claim recoverable after lease expiry if database commit is uncertain.
      logger.error({ notificationJobId: job.id }, 'Notification transaction failed; lease recovery required');
      counts.notificationsFailed++;
    }
  }
  return counts;
}
