import { z } from 'zod';
import { config } from '../../config/index.js';
import type { ApiRouter } from '../../http/route.js';
import { businessInfo } from '../system/routes.js';

const AdminConfig = z
  .object({
    timezone: z.string(),
    dayCountingMode: z.string(),
    lateHourlyPolicy: z.string(),
    schedule: z.object({
      weekly: z.record(
        z.string(),
        z.union([z.object({ open: z.string(), close: z.string() }), z.literal('closed')]),
      ),
      overrides: z.array(z.record(z.string(), z.unknown())),
    }),
    paymentDestinations: z.array(
      z.object({
        id: z.string(),
        bankName: z.string(),
        accountName: z.string(),
        accountNumber: z.string(),
        active: z.boolean(),
      }),
    ),
    support: z.record(z.string(), z.string().optional()),
    today: z.object({
      date: z.string(),
      open: z.boolean(),
      isOpenNow: z.boolean(),
      opensAt: z.string().nullable(),
      closesAt: z.string().nullable(),
    }),
  })
  .meta({
    id: 'AdminConfig',
    description: 'Read-only view of megatron.config.ts (secrets excluded)',
  });

export function registerAdminConfigRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/config',
    operationId: 'getAdminConfig',
    summary: 'Business configuration in force',
    description: 'Edit megatron.config.ts and redeploy to change these values.',
    tags: ['Admin · Config'],
    auth: 'admin',
    response: { status: 200, description: 'Config', schema: AdminConfig },
    handler: async () => ({
      timezone: config.timezone,
      dayCountingMode: config.dayCountingMode,
      lateHourlyPolicy: config.lateHourlyPolicy,
      schedule: config.schedule,
      paymentDestinations: config.paymentDestinations,
      support: config.support,
      today: businessInfo().today,
    }),
  });
}
