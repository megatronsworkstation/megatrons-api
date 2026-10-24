import { z } from 'zod';
import {
  applyRuntimeConfig,
  config,
  ensureRuntimeConfig,
  persistRuntimeConfig,
} from '../../config/index.js';
import { PaymentDestination, ScheduleOverrides, WeeklySchedule } from '../../config/app-config.js';
import { getDb } from '../../db/client.js';
import { recordAdminAction } from '../../lib/audit.js';
import { emitAdminEvent } from '../../lib/events.js';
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
    description: 'Current business configuration in force',
  });

const UpdateAdminConfigBody = z
  .object({
    dayCountingMode: z.literal('ATTENDANCE_DAYS').optional().meta({
      description:
        'Multi-day passes count only the days the customer comes in. This is the only mode; other values are rejected.',
    }),
    lateHourlyPolicy: z.enum(['BLOCK_LATE_ACTIVATION', 'ALLOW_SHORTENED_WITH_ACK']).optional(),
    schedule: z
      .object({
        weekly: WeeklySchedule,
        overrides: ScheduleOverrides.default([]).meta({
          description:
            'One entry per date: `{ date, closed: true, note? }` for a holiday, or `{ date, open, close, note? }` for one-off hours (`closed: false` is allowed with hours).',
        }),
      })
      .optional(),
    paymentDestinations: z.array(PaymentDestination).min(1).optional(),
    support: z
      .object({
        email: z.email().optional(),
        phone: z.string().trim().max(40).optional(),
        whatsapp: z.string().trim().max(40).optional(),
      })
      .optional()
      .meta({ description: 'Replaces all support contacts' }),
  })
  .meta({ id: 'UpdateAdminConfigBody' });

function view() {
  return {
    timezone: config.timezone,
    dayCountingMode: config.dayCountingMode,
    lateHourlyPolicy: config.lateHourlyPolicy,
    schedule: config.schedule,
    paymentDestinations: config.paymentDestinations,
    support: config.support,
    today: businessInfo().today,
  };
}

export function registerAdminConfigRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/config',
    operationId: 'getAdminConfig',
    summary: 'Business configuration in force',
    tags: ['Admin · Config'],
    auth: 'admin',
    response: { status: 200, description: 'Config', schema: AdminConfig },
    handler: async () => {
      await ensureRuntimeConfig();
      return view();
    },
  });

  api.route({
    method: 'patch',
    path: '/config',
    operationId: 'updateAdminConfig',
    summary: 'Update dynamic business configuration',
    description: [
      'Updates opening hours, date overrides, payment destinations, the late hourly policy and support contacts. Each section sent replaces that section.',
      'The merged settings are validated like megatron.config.ts: real dates, open before close, no duplicate dates, unique destination ids and at least one active destination.',
    ].join('\n\n'),
    tags: ['Admin · Config'],
    auth: 'admin',
    body: UpdateAdminConfigBody,
    response: { status: 200, description: 'Updated Config', schema: AdminConfig },
    handler: async ({ body, auth, requestId }) => {
      const { dayCountingMode: _mode, ...updates } = body;
      const next = await getDb().transaction(async (tx) => {
        const saved = await persistRuntimeConfig(tx, updates);
        await recordAdminAction(tx, {
          adminId: auth!.user.id,
          requestId,
          action: 'CONFIG_UPDATED',
          targetType: 'config',
          targetId: 'current',
          changes: updates,
        });
        await emitAdminEvent(tx, 'CONFIG_UPDATED', {
          updatedBy: auth!.user.id,
          sections: Object.keys(updates),
        });
        return saved;
      });
      applyRuntimeConfig(next);
      return view();
    },
  });
}
