import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { safeEqual } from '../lib/crypto.js';
import { CSRF_COOKIE, CSRF_HEADER, csrfToken } from '../modules/auth/csrf.js';
import { SESSION_COOKIE } from '../modules/auth/session.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * §6.3 — cookie-authenticated writes must come from an allowed web origin.
 * Browsers always send Origin on cross-site POSTs, so a missing Origin is allowed only
 * when the request carries no cookies (non-browser clients, Vercel Cron).
 */
export function originCheck(req: Request, _res: Response, next: NextFunction) {
  if (SAFE.has(req.method)) return next();
  const origin = req.get('origin');
  if (origin) {
    if (!env.WEB_ORIGINS.includes(origin)) {
      throw new AppError('FORBIDDEN', 'Origin not allowed.');
    }
    return next();
  }
  if (req.get('cookie')) {
    throw new AppError('FORBIDDEN', 'Missing Origin header.');
  }
  next();
}

/** Signed double-submit token is bound to the opaque session cookie. */
export function assertCsrf(req: Request): void {
  const session: unknown = req.cookies?.[SESSION_COOKIE];
  const cookie: unknown = req.cookies?.[CSRF_COOKIE];
  const header = req.get(CSRF_HEADER);
  if (typeof session !== 'string' || typeof cookie !== 'string' || !header ||
      cookie.length > 100 || header.length > 100 || !safeEqual(cookie, header) ||
      !safeEqual(header, csrfToken(session))) {
    throw new AppError('FORBIDDEN', 'Missing or invalid CSRF token.');
  }
}

export function csrfCheck(req: Request, _res: Response, next: NextFunction): void {
  if (req.auth && !SAFE.has(req.method)) assertCsrf(req);
  next();
}
