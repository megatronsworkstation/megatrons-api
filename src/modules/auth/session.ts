import { and, eq, gt, isNull } from 'drizzle-orm';
import type { CookieOptions, Response } from 'express';
import { config } from '../../config/index.js';
import { env, isProd } from '../../config/env.js';
import type { Executor } from '../../db/client.js';
import { authSessions, users } from '../../db/schema/index.js';
import { keyedHash, randomToken } from '../../lib/crypto.js';
import { clearCsrfCookie, setCsrfCookie } from './csrf.js';

/** §5.3, §6.3 — opaque cookie token; only its keyed hash is stored. */

// `__Host-` requires Secure, Path=/ and no Domain attribute.
export const SESSION_COOKIE = isProd && !env.COOKIE_DOMAIN ? '__Host-mg_session' : 'mg_session';

const tokenHash = (token: string) => keyedHash('session', token);

/** Throttle last_seen_at writes to once per 5 minutes per session. */
const LAST_SEEN_THROTTLE_MS = 5 * 60_000;

export type SessionUser = typeof users.$inferSelect;

export async function createAuthSession(
  db: Executor,
  userId: string,
  meta: { userAgent?: string; ip?: string } = {},
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + config.auth.sessionTtlDays * 86_400_000);
  await db.insert(authSessions).values({
    userId,
    tokenHash: tokenHash(token),
    userAgent: meta.userAgent?.slice(0, 500) ?? null,
    ip: meta.ip ?? null,
    expiresAt,
  });
  return { token, expiresAt };
}

export async function resolveAuthSession(db: Executor, token: string) {
  const now = new Date();
  const [row] = await db
    .select({ session: authSessions, user: users })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(
      and(
        eq(authSessions.tokenHash, tokenHash(token)),
        isNull(authSessions.revokedAt),
        gt(authSessions.expiresAt, now),
      ),
    )
    .limit(1);
  if (!row) return null;

  if (now.getTime() - row.session.lastSeenAt.getTime() > LAST_SEEN_THROTTLE_MS) {
    await db
      .update(authSessions)
      .set({ lastSeenAt: now })
      .where(eq(authSessions.id, row.session.id));
  }
  return row;
}

export async function revokeAuthSession(db: Executor, sessionId: string): Promise<void> {
  await db
    .update(authSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(authSessions.id, sessionId), isNull(authSessions.revokedAt)));
}

/** Logout everywhere: suspension, deactivation, email change (§6.3, §9.1). */
export async function revokeAllAuthSessions(db: Executor, userId: string): Promise<void> {
  await db
    .update(authSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)));
}

function cookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  };
}

export function setSessionCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(), expires: expiresAt });
  setCsrfCookie(res, token, expiresAt);
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, cookieOptions());
  clearCsrfCookie(res);
}
