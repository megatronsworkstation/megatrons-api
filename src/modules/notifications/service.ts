import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb, type Executor } from '../../db/client.js';
import { notificationJobs, pendingEmailChanges, users } from '../../db/schema/index.js';
import { env } from '../../config/env.js';
import { decrypt } from '../../lib/crypto.js';
import { MailError, notificationSender } from './plunk.js';

export async function enqueue(
  db: Executor,
  type: typeof notificationJobs.$inferInsert.type,
  userId: string,
  toEmail: string,
  eventKey: string,
  payload: Record<string, unknown> = {},
) {
  await db
    .insert(notificationJobs)
    .values({ type, userId, toEmail, eventKey, payload })
    .onConflictDoNothing({ target: notificationJobs.eventKey });
}
const escape = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
export async function drainNotifications() {
  const counts = { notificationsSent: 0, notificationsFailed: 0, notificationsDeferred: false };
  const sender = notificationSender();
  if (!sender) return { ...counts, notificationsDeferred: true };
  const db = getDb();
  const deadline = Date.now() + 25_000;
  for (let i = 0; i < 20 && Date.now() < deadline; i++) {
    const job = await db.transaction(async (tx) => {
      const now = new Date();
      const [row] = await tx
        .select()
        .from(notificationJobs)
        .where(
          and(
            eq(notificationJobs.status, 'PENDING'),
            lte(notificationJobs.nextAttemptAt, now),
            or(isNull(notificationJobs.lockedUntil), lte(notificationJobs.lockedUntil, now)),
          ),
        )
        .orderBy(asc(notificationJobs.nextAttemptAt), asc(notificationJobs.id))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!row) return null;
      const [claimed] = await tx
        .update(notificationJobs)
        .set({
          leaseToken: crypto.randomUUID(),
          lockedUntil: new Date(Date.now() + 60_000),
          attemptCount: row.attemptCount + 1,
          firstAttemptAt: row.firstAttemptAt ?? now,
        })
        .where(eq(notificationJobs.id, row.id))
        .returning();
      return claimed!;
    });
    if (!job) break;
    await db.transaction(async (tx) => {
      const [user] = job.userId
        ? await tx.select().from(users).where(eq(users.id, job.userId)).for('update')
        : [];
      const owned = and(
        eq(notificationJobs.id, job.id),
        eq(notificationJobs.leaseToken, job.leaseToken!),
        eq(notificationJobs.status, 'PENDING'),
      );
      const [current] = await tx.select().from(notificationJobs).where(owned).for('update');
      if (!current || !current.lockedUntil || current.lockedUntil <= new Date()) return;
      const finish = async (patch: Partial<typeof notificationJobs.$inferInsert>) =>
        tx
          .update(notificationJobs)
          .set({ ...patch, leaseToken: null, lockedUntil: null })
          .where(owned);
      if (
        ![
          'ACCOUNT_INVITATION',
          'EMAIL_CHANGE_CHALLENGE',
          'EMAIL_CHANGED_NOTICE',
          'PURCHASE_REJECTED',
          'SESSION_ACTIVATED',
        ].includes(job.type) ||
        !user ||
        user.status !== 'ACTIVE' ||
        current.attemptCount > 8 ||
        (!['EMAIL_CHANGE_CHALLENGE', 'EMAIL_CHANGED_NOTICE'].includes(job.type) &&
          job.toEmail.toLowerCase() !== user.emailNormalized)
      ) {
        await finish({ status: 'FAILED', lastError: 'NOTIFICATION_OBSOLETE' });
        counts.notificationsFailed++;
        return;
      }
      let subject = 'Megatron account update';
      let text = 'Your account has been updated.';
      let url: string | undefined;
      if (job.type === 'ACCOUNT_INVITATION') {
        subject = 'Your Megatron account';
        text = 'Your account is ready. Sign in with Google using this email address.';
        url = new URL('/sign-in', env.WEB_ORIGINS[0]).href;
      }
      if (job.type === 'EMAIL_CHANGE_CHALLENGE') {
        const [pending] = await tx
          .select()
          .from(pendingEmailChanges)
          .where(eq(pendingEmailChanges.userId, user.id));
        if (
          !pending ||
          pending.email !== job.toEmail ||
          pending.tokenHash !== job.payload.tokenHash ||
          pending.expiresAt <= new Date()
        ) {
          await finish({ status: 'FAILED', lastError: 'NOTIFICATION_OBSOLETE' });
          counts.notificationsFailed++;
          return;
        }
        subject = 'Verify your new Megatron email';
        text = 'Confirm this email address to complete the account change.';
        url =
          new URL('/auth/email-change', env.WEB_ORIGINS[0]).href +
          '?token=' +
          encodeURIComponent(decrypt(String(job.payload.tokenEncrypted)));
      }
      if (job.type === 'EMAIL_CHANGED_NOTICE') {
        subject = 'Your Megatron email changed';
        text =
          'The email address on your account changed. Contact support if you did not request this.';
      }
      if (job.type === 'SESSION_ACTIVATED') {
        subject = 'Your Megatron plan is active';
        text = 'Your plan has been activated. Sign in to view your access and attendance.';
      }
      if (job.type === 'PURCHASE_REJECTED') {
        subject = 'Your payment needs attention';
        text = String(job.payload.reason ?? 'Please contact support about your payment.');
      }
      try {
        const accepted = await sender.send(
          {
            to: job.toEmail,
            subject,
            html: `<p>${escape(text)}</p>${url ? `<p><a href="${escape(url)}">Continue</a></p>` : ''}`,
          },
          job.eventKey,
        );
        await finish({
          status: 'SENT',
          sentAt: new Date(),
          providerMessageId: accepted.providerId,
          lastError: null,
        });
        counts.notificationsSent++;
      } catch (error) {
        const safe =
          error instanceof MailError ? error : new MailError('MAIL_ACCEPTANCE_UNKNOWN', true);
        const retry =
          safe.retryable &&
          current.attemptCount < 8 &&
          Date.now() - current.firstAttemptAt!.getTime() < 7 * 86_400_000;
        await finish({
          status: retry ? 'PENDING' : 'FAILED',
          lastError: safe.code,
          nextAttemptAt: new Date(
            Date.now() +
              Math.max(safe.retryAfterSeconds, 60 * 2 ** (current.attemptCount - 1)) * 1000,
          ),
        });
        if (!retry) counts.notificationsFailed++;
      }
    });
  }
  return counts;
}
