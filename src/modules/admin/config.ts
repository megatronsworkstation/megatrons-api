import { z } from 'zod';
import { config, ensureRuntimeConfig, persistRuntimeConfig } from '../../config/index.js';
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
    dayCountingMode: z.enum(['ATTENDANCE_DAYS', 'CALENDAR_DAYS']).optional(),
    lateHourlyPolicy: z
      .enum(['BLOCK_LATE_ACTIVATION', 'ALLOW_SHORTENED_WITH_ACK'])
      .optional(),
    schedule: z
      .object({
        weekly: z.record(
          z.string(),
          z.union([
            z.object({ open: z.string(), close: z.string() }),
            z.literal('closed'),
          ]),
        ),
        overrides: z.array(z.record(z.string(), z.unknown())).default([]),
      })
      .optional(),
    paymentDestinations: z
      .array(
        z.object({
          id: z.string(),
          bankName: z.string(),
          accountName: z.string(),
          accountNumber: z.string(),
          active: z.boolean(),
        }),
      )
      .optional(),
    support: z.record(z.string(), z.string().optional()).optional(),
  })
  .meta({ id: 'UpdateAdminConfigBody' });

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
      return {
        timezone: config.timezone,
        dayCountingMode: config.dayCountingMode,
        lateHourlyPolicy: config.lateHourlyPolicy,
        schedule: config.schedule,
        paymentDestinations: config.paymentDestinations,
        support: config.support,
        today: businessInfo().today,
      };
    },
  });

  api.route({
    method: 'patch',
    path: '/config',
    operationId: 'updateAdminConfig',
    summary: 'Update dynamic business configuration',
    description:
      'Updates schedules, date overrides, payment destinations, policies and support contacts.',
    tags: ['Admin · Config'],
    auth: 'admin',
    body: UpdateAdminConfigBody,
    response: { status: 200, description: 'Updated Config', schema: AdminConfig },
    handler: async (ctx) => {
      const { body, auth } = ctx;
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { adminActions, adminEvents } = await import('../../db/schema/ops.js');
      const { AppError } = await import('../../lib/errors.js');

      if (body.paymentDestinations) {
        if (!body.paymentDestinations.some((d) => d.active)) {
          throw new AppError(
            'VALIDATION_ERROR',
            'At least one payment destination must be active',
          );
        }
      }

      await persistRuntimeConfig(body as any);

      if (auth?.user) {
        await db.insert(adminActions).values({
          adminId: auth.user.id,
          action: 'UPDATE_CONFIG',
          targetType: 'SYSTEM',
          targetId: 'config',
          changes: body as Record<string, unknown>,
        });

        await db.insert(adminEvents).values({
          type: 'CONFIG_UPDATED',
          payload: { updatedBy: auth.user.id },
        });
      }

      return {
        timezone: config.timezone,
        dayCountingMode: config.dayCountingMode,
        lateHourlyPolicy: config.lateHourlyPolicy,
        schedule: config.schedule,
        paymentDestinations: config.paymentDestinations,
        support: config.support,
        today: businessInfo().today,
      };
    },
  });
}
