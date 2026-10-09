import { waitUntil } from '@vercel/functions';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../../config/env.js';
import { getDb } from '../../db/client.js';
import { logger } from '../../lib/logger.js';
import { drainNotifications } from './worker.js';

/** Cron is the recovery path; this only reduces latency after a successful write. */
export function notificationBackground(req: Request, res: Response, next: NextFunction) {
  if (env.NODE_ENV !== 'test' && env.PLUNK_API_KEY && ['POST', 'PATCH', 'DELETE'].includes(req.method)) {
    // Register waitUntil during the request, before sending headers or leaving its context.
    const task = new Promise<void>((resolve) => {
      res.once('close', resolve);
      res.once('finish', resolve);
    }).then(async () => {
      if (!res.writableFinished || res.statusCode < 200 || res.statusCode >= 300) return;
      await drainNotifications(getDb(), { limit: 5, budgetMs: 20_000 });
    }).catch(() => logger.error('Background notification drain failed; cron will retry'));
    waitUntil(task);
  }
  next();
}
