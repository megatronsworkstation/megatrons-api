import { z } from 'zod';
import type { ApiRouter } from '../../http/route.js';
import { Accepted, IdParams, page, ReasonBody } from '../../http/schemas.js';
import {
  AdminListVouchersQuery,
  AdminVoucher,
  AdminVoucherDetail,
  IdOrCodeParams,
  ListMyVouchersQuery,
  Voucher,
  VoucherDetail,
} from './schemas.js';

export function registerVoucherRoutes(api: ApiRouter) {
  const tags = ['Vouchers'];

  api.route({
    method: 'get',
    path: '/me/vouchers',
    operationId: 'listVouchers',
    summary: 'My vouchers',
    description: 'The UI may label REDEEMED as "Used".',
    tags,
    auth: 'user',
    query: ListMyVouchersQuery,
    response: { status: 200, description: 'Vouchers', schema: page(Voucher) },
  });

  api.route({
    method: 'get',
    path: '/me/vouchers/:idOrCode',
    operationId: 'checkVoucher',
    summary: 'Check one of my vouchers (no activation)',
    tags,
    auth: 'user',
    params: IdOrCodeParams,
    response: { status: 200, description: 'Voucher', schema: VoucherDetail },
    errors: ['NOT_FOUND'],
  });
}

export function registerAdminVoucherRoutes(api: ApiRouter) {
  const tags = ['Admin · Vouchers'];

  api.route({
    method: 'get',
    path: '/vouchers',
    operationId: 'adminListVouchers',
    summary: 'List vouchers',
    tags,
    auth: 'admin',
    query: AdminListVouchersQuery,
    response: { status: 200, description: 'Vouchers', schema: page(AdminVoucher) },
  });

  api.route({
    method: 'get',
    path: '/vouchers/:idOrCode',
    operationId: 'getVoucher',
    summary: 'Voucher detail and history',
    tags,
    auth: 'admin',
    params: IdOrCodeParams,
    response: { status: 200, description: 'Voucher', schema: AdminVoucherDetail },
    errors: ['NOT_FOUND'],
  });

  api.route({
    method: 'post',
    path: '/vouchers/:id/resend',
    operationId: 'resendVoucher',
    summary: 'Re-send an unused voucher to the customer',
    description: 'Queues an email with the existing code; no new code is created.',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 202, description: 'Queued', schema: Accepted },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
  });

  api.route({
    method: 'post',
    path: '/vouchers/:id/revoke',
    operationId: 'revokeVoucher',
    summary: 'Revoke an unused voucher',
    description:
      'Cancels its pending purchase and notifies the customer. Redeemed vouchers: terminate the session instead (§3.7).',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    body: ReasonBody,
    response: { status: 200, description: 'Revoked', schema: AdminVoucherDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'VOUCHER_REDEEMED', 'VOUCHER_REVOKED'],
  });

  api.route({
    method: 'post',
    path: '/vouchers/:code/check-in',
    operationId: 'checkInVoucher',
    summary: 'Check in a user using their voucher code',
    tags,
    auth: 'admin',
    idempotent: true,
    params: z.object({ code: z.string() }),
    response: { 
      status: 200, 
      description: 'Checked In', 
      schema: z.object({ sessionId: z.string(), daysUsed: z.number().nullable(), status: z.string() }) 
    },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { vouchers, purchaseSessions } = await import('../../db/schema/purchases.js');
      const { usageSessions, checkIns } = await import('../../db/schema/sessions.js');
      const { eq } = await import('drizzle-orm');
      const { AppError } = await import('../../lib/errors.js');
      const { voucherCodeHash } = await import('../../lib/crypto.js');

      const code = ctx.params.code;
      const hash = voucherCodeHash(code);

      return await db.transaction(async (tx) => {
        const [voucher] = await tx.select().from(vouchers).where(eq(vouchers.codeHash, hash));
        if (!voucher) throw new AppError('NOT_FOUND', 'Voucher not found');
        if (voucher.status !== 'UNUSED' && voucher.status !== 'REDEEMED') {
          throw new AppError('INVALID_STATE', `Voucher is ${voucher.status}`);
        }

        const [purchase] = await tx.select().from(purchaseSessions).where(eq(purchaseSessions.id, voucher.purchaseSessionId));
        if (!purchase) throw new AppError('NOT_FOUND', 'Purchase not found');
        if (purchase.status !== 'VERIFIED') throw new AppError('INVALID_STATE', 'Purchase is not verified yet');

        let sessionId: string;
        let daysUsed: number | null = null;
        let sessionStatus: string;

        if (voucher.status === 'UNUSED') {
          // First check in
          const startedAt = new Date();
          const startBusinessDate = startedAt.toISOString().split('T')[0] as string;
          let expiresAt: Date | null = null;
          let newDaysUsed: number | null = null;
          
          const planSnap: any = purchase.planSnapshot;

          if (planSnap.durationUnit === 'HOURS') {
            expiresAt = new Date(startedAt.getTime() + planSnap.durationValue * 60 * 60 * 1000);
          } else {
            newDaysUsed = 1;
            if (planSnap.durationValue === 1) {
              // Day pass
              expiresAt = new Date(startedAt);
              expiresAt.setHours(23, 59, 59, 999);
            }
          }

          const [session] = await tx.insert(usageSessions).values({
            userId: voucher.userId,
            voucherId: voucher.id,
            purchaseSessionId: purchase.id,
            planSnapshot: planSnap,
            status: 'ACTIVE',
            startedAt,
            startBusinessDate,
            expiresAt,
            daysUsed: newDaysUsed,
          }).returning();

          await tx.update(vouchers).set({ status: 'REDEEMED' }).where(eq(vouchers.id, voucher.id));
          
          sessionId = session!.id;
          daysUsed = session!.daysUsed;
          sessionStatus = session!.status;
          
          await tx.insert(checkIns).values({
            usageSessionId: sessionId,
            businessDate: startBusinessDate,
            checkedInAt: startedAt,
            checkedInBy: ctx.auth!.user.id,
            accessEndsAt: expiresAt || new Date(startedAt.getTime() + 24 * 60 * 60 * 1000),
            closingAt: new Date(startedAt.getTime() + 24 * 60 * 60 * 1000), // mock closing
          });
        } else {
          // Already redeemed, find active session
          const [session] = await tx.select().from(usageSessions).where(eq(usageSessions.voucherId, voucher.id));
          if (!session || session.status !== 'ACTIVE') throw new AppError('INVALID_STATE', 'No active session for voucher');
          
          sessionId = session.id;
          daysUsed = session.daysUsed;
          sessionStatus = session.status;
          
          const startedAt = new Date();
          const businessDate = startedAt.toISOString().split('T')[0] as string;
          
          const planSnap: any = session.planSnapshot;

          // If it's a flexible day plan, increment daysUsed if it's a new day
          if (planSnap.dayCountingMode === 'ATTENDANCE_DAYS') {
            const existingCheckIns = await tx.select().from(checkIns).where(eq(checkIns.usageSessionId, sessionId));
            const checkedInToday = existingCheckIns.some(c => c.businessDate === businessDate);
            if (!checkedInToday) {
              daysUsed = (session.daysUsed || 0) + 1;
              let newExpiresAt = session.expiresAt;
              const newStatus = session.status;
              if (daysUsed >= planSnap.durationValue) {
                newExpiresAt = new Date(startedAt);
                newExpiresAt.setHours(23, 59, 59, 999);
              }
              await tx.update(usageSessions).set({ daysUsed, expiresAt: newExpiresAt, status: newStatus as any }).where(eq(usageSessions.id, sessionId));
            }
          }

          // Insert checkin (ignoring unique constraint errors gracefully if already checked in)
          await tx.insert(checkIns).values({
            usageSessionId: sessionId,
            businessDate,
            checkedInAt: startedAt,
            checkedInBy: ctx.auth!.user.id,
            accessEndsAt: session.expiresAt || new Date(startedAt.getTime() + 24 * 60 * 60 * 1000),
            closingAt: new Date(startedAt.getTime() + 24 * 60 * 60 * 1000),
          }).onConflictDoNothing();
        }

        return { sessionId, daysUsed, status: sessionStatus };
      });
    },
  });
}
