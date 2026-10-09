import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { BusinessDate, Timestamp } from '../../http/schemas.js';
import { hoursFor, openingStatus, addDays, businessDate } from '../../lib/time.js';
import { MULTIPART_MAX_BYTES } from '../purchases/upload.js';
import { runMaintenance } from './maintenance.js';

const DayHours = z
  .object({
    date: BusinessDate,
    open: z.boolean(),
    opensAt: Timestamp.nullable(),
    closesAt: Timestamp.nullable(),
  })
  .meta({ id: 'DayHours' });

const BusinessInfo = z
  .object({
    serverNow: Timestamp,
    timezone: z.literal('Africa/Lagos'),
    today: DayHours.extend({ isOpenNow: z.boolean() }),
    upcoming: z.array(DayHours).meta({ description: 'Next 7 days, starting tomorrow' }),
    support: z.object({
      email: z.string().optional(),
      phone: z.string().optional(),
      whatsapp: z.string().optional(),
    }),
    receiptUploads: z.object({
      maxBytes: z.int().positive(),
      allowedTypes: z.array(z.string()),
      field: z.literal('file'),
      transport: z.literal('multipart/form-data'),
    }),
  })
  .meta({ id: 'BusinessInfo' });

function dayHours(date: string) {
  const h = hoursFor(date, config.schedule);
  return {
    date,
    open: !!h,
    opensAt: h?.opensAt.toISOString() ?? null,
    closesAt: h?.closesAt.toISOString() ?? null,
  };
}

export function businessInfo(now = new Date()) {
  const status = openingStatus(now, config.schedule);
  const today = businessDate(now);
  return {
    serverNow: now.toISOString(),
    timezone: config.timezone,
    today: { ...dayHours(today), isOpenNow: status.isOpen },
    upcoming: Array.from({ length: 7 }, (_, i) => dayHours(addDays(today, i + 1))),
    support: config.support,
    receiptUploads: {
      maxBytes: MULTIPART_MAX_BYTES, allowedTypes: config.uploads.allowedTypes,
      field: 'file' as const, transport: 'multipart/form-data' as const,
    },
  };
}

export function registerSystemRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/health',
    operationId: 'health',
    summary: 'Liveness and database check',
    tags: ['System'],
    auth: 'public',
    response: {
      status: 200,
      description: 'Healthy',
      schema: z.object({ ok: z.literal(true), db: z.literal('up') }),
    },
    handler: async () => {
      await getDb().execute(sql`select 1`);
      return { ok: true as const, db: 'up' as const };
    },
  });

  api.route({
    method: 'get',
    path: '/info',
    operationId: 'getBusinessInfo',
    summary: 'Opening hours, server time and support contacts',
    description: 'Public. All dates are WAT business dates; timestamps are UTC.',
    tags: ['System'],
    auth: 'public',
    response: { status: 200, description: 'Business info', schema: BusinessInfo },
    handler: async () => businessInfo(),
  });

  api.route({
    method: 'get',
    path: '/internal/cron/run',
    operationId: 'runCron',
    summary: 'Scheduled maintenance (Vercel Cron)',
    description:
      'Runs bounded notification retries, session expiry, authentication/event metadata retention and conservative receipt-object cleanup. SENT means provider acceptance. Authenticated with `Authorization: Bearer $CRON_SECRET`.',
    tags: ['System'],
    auth: 'cron',
    response: {
      status: 200,
      description: 'Work done',
      schema: z.object({
        notificationsSent: z.int(),
        notificationsFailed: z.int(),
        notificationsSkipped: z.int(),
        notificationsRetried: z.int(),
        notificationsDeferred: z.boolean(),
        sessionsExpired: z.int(),
        requestKeysDeleted: z.int(),
        uploadsCleaned: z.int(),
        uploadCleanupFailed: z.int(),
        oauthStatesDeleted: z.int(),
        invitationsDeleted: z.int(),
        authSessionsDeleted: z.int(),
        rateLimitsDeleted: z.int(),
        emailVerificationsDeleted: z.int(),
        adminEventsDeleted: z.int(),
      }),
    },
    handler: async ({ res }) => {
      res.set('Cache-Control', 'no-store');
      return runMaintenance(getDb());
    },
  });
}
