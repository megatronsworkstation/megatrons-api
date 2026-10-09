import type { CookieOptions, Response } from 'express';
import { env, isProd } from '../../config/env.js';
import { keyedHash } from '../../lib/crypto.js';

export const CSRF_COOKIE = isProd && !env.COOKIE_DOMAIN ? '__Host-mg_csrf' : 'mg_csrf';
export const CSRF_HEADER = 'x-csrf-token';
export const csrfToken = (sessionToken: string) => keyedHash('csrf', sessionToken);

function cookieOptions(): CookieOptions {
  return { httpOnly: false, secure: isProd, sameSite: 'lax', path: '/',
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}) };
}

export function setCsrfCookie(res: Response, sessionToken: string, expiresAt?: Date): string {
  const token = csrfToken(sessionToken);
  res.cookie(CSRF_COOKIE, token, { ...cookieOptions(), ...(expiresAt ? { expires: expiresAt } : {}) });
  return token;
}

export function clearCsrfCookie(res: Response): void {
  res.clearCookie(CSRF_COOKIE, cookieOptions());
}
