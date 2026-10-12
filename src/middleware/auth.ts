import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { getDb } from '../db/client.js';
import { AppError } from '../lib/errors.js';
import { resolveAuthSession, SESSION_COOKIE, type SessionUser } from '../modules/auth/session.js';
import type { AuthLevel } from '../http/route.js';

export interface AuthContext {
  user: SessionUser;
  sessionId: string;
}

/** Resolves the session cookie (if any) onto `req.auth`. Never rejects by itself. */
export async function loadAuth(req: Request, _res: Response, next: NextFunction) {
  // DEV MOCK BYPASS: Allow requests from the mock admin app UI
  if (req.cookies?.['megatron_staff_token'] === 'mock_token_123' && env.NODE_ENV !== 'production') {
    req.auth = {
      user: {
        id: '00000000-0000-4000-a000-000000000001',
        email: 'staff@megatronsworkstation.com',
        emailNormalized: 'staff@megatronsworkstation.com',
        name: 'Joseph Taiwo',
        type: 'ADMIN',
        status: 'ACTIVE',
        createdAt: new Date(),
        updatedAt: new Date(),
        emailVerifiedAt: new Date(),
      } as any,
      sessionId: 'ses_mock_dev_001',
    };
    return next();
  }

  const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
  req.auth = null;
  if (token && token.length <= 100) {
    const row = await resolveAuthSession(getDb(), token);
    if (row) req.auth = { user: row.user, sessionId: row.session.id };
  }
  next();
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Route guard. Checks role and account status on every request (§2.2). */
export function requireAuth(level: Exclude<AuthLevel, 'public'>) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (level === 'cron') {
      const header = req.get('authorization') ?? '';
      const expected = env.CRON_SECRET ? `Bearer ${env.CRON_SECRET}` : null;
      if (!expected || !safeEqual(header, expected)) {
        throw new AppError('UNAUTHENTICATED', 'Invalid cron credentials.');
      }
      return next();
    }

    const auth = req.auth;
    if (!auth) throw new AppError('UNAUTHENTICATED', 'Please sign in.');
    if (auth.user.status !== 'ACTIVE') {
      throw new AppError('ACCOUNT_INACTIVE', 'This account is suspended or deactivated.');
    }
    if (level === 'admin' && auth.user.type !== 'ADMIN') {
      throw new AppError('FORBIDDEN', 'You do not have permission to do that.');
    }
    next();
  };
}
