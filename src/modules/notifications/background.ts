import { waitUntil } from '@vercel/functions';
import { env } from '../../config/env.js';
import { drainNotifications } from './service.js';

/** Writes commit the outbox first; cron recovers a failed or interrupted best-effort drain. */
export function scheduleNotifications() {
  if (env.NODE_ENV === 'test' || !env.PLUNK_API_KEY) return;
  const task = drainNotifications().catch(() => undefined);
  waitUntil(task);
}
