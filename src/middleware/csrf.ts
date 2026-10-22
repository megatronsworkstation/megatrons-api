import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';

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
    const normalizedOrigin = origin.toLowerCase().replace(/\/+$/, '');
    const isAllowed = env.WEB_ORIGINS.some(
      (o) => o.toLowerCase().replace(/\/+$/, '') === normalizedOrigin,
    );
    if (!isAllowed) {
      throw new AppError('FORBIDDEN', 'Origin not allowed.');
    }
    return next();
  }
  if (req.get('cookie')) {
    throw new AppError('FORBIDDEN', 'Missing Origin header.');
  }
  next();
}
