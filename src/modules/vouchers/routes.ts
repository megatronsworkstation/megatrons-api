import { z } from 'zod';
import type { ApiRouter } from '../../http/route.js';
import { Accepted, IdParams, page, ReasonBody } from '../../http/schemas.js';
import { getDb } from '../../db/client.js';
import { getMyVoucher, listMyVouchers } from './read.js';
import { getAdminVoucher } from './admin-read.js';
import { listAdminVouchers } from './admin-list.js';
import { resendVoucher, revokeVoucher } from './service.js';
import { checkInVoucher } from '../sessions/service.js';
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
    handler: async ({ auth, query, res }) => {
      res.set('Cache-Control', 'no-store');
      return listMyVouchers(getDb(), auth!.user.id, query);
    },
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
    handler: async ({ auth, params, res }) => {
      res.set('Cache-Control', 'no-store');
      return getMyVoucher(getDb(), auth!.user.id, params.idOrCode);
    },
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
    handler: async ({ auth, query, res }) => {
      res.set('Cache-Control', 'no-store');
      return listAdminVouchers(getDb(), auth!.user.id, query);
    },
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
    handler: async ({ params, res }) => {
      res.set('Cache-Control', 'no-store');
      return getAdminVoucher(getDb(), params.idOrCode);
    },
  });

  api.route({
    method: 'post',
    path: '/vouchers/:id/resend',
    operationId: 'resendVoucher',
    summary: 'Re-send an unused voucher to the customer',
    description: 'Queues an email with the existing code; no new code is created.',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    response: { status: 202, description: 'Queued', schema: Accepted },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
    handler: async ({ auth, params, idempotencyKey, requestId }) =>
      resendVoucher(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!),
  });

  api.route({
    method: 'post',
    path: '/vouchers/:id/revoke',
    operationId: 'revokeVoucher',
    summary: 'Revoke an unused voucher',
    description:
      'Cancels its pending or verified purchase, preserves bank evidence and queues a notification. Redeemed vouchers use session termination.',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    body: ReasonBody.extend({ reason: ReasonBody.shape.reason.refine((value) => !value.includes('\0')) }),
    response: { status: 200, description: 'Revoked', schema: AdminVoucherDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'VOUCHER_REDEEMED', 'VOUCHER_REVOKED'],
    handler: async ({ auth, params, body, idempotencyKey, requestId }) =>
      revokeVoucher(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!, body.reason),
  });

  api.route({
    method: 'post', path: '/vouchers/:code/check-in', operationId: 'checkInVoucher',
    summary: 'Check in using a voucher with an existing bank review',
    description: 'Uses the shared activation and attendance rules. Unused vouchers need complete saved bank verification. Late hourly activation requires acknowledgedShortenedMinutes. Repeated attendance uses the existing WAT-date record.',
    tags, auth: 'admin', idempotent: true,
    params: z.object({ code: z.string().trim().min(4).max(64) }),
    body: z.object({ acknowledgedShortenedMinutes: z.int().nonnegative().optional() }),
    response: { status: 200, description: 'Checked in',
      schema: z.object({ sessionId: z.uuid(), daysUsed: z.int().nullable(), status: z.enum(['ACTIVE', 'EXPIRED', 'TERMINATED']) }) },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'ACCOUNT_INACTIVE', 'RECEIPT_CHANGED', 'PAYMENT_AMOUNT_MISMATCH',
      'PAYMENT_ALREADY_USED', 'VOUCHER_REVOKED', 'USER_HAS_ACTIVE_SESSION', 'SESSION_EXPIRED', 'SESSION_TERMINATED',
      'OUTSIDE_OPENING_HOURS', 'INSUFFICIENT_TIME_BEFORE_CLOSING'],
    handler: async ({ auth, params, body, idempotencyKey, requestId }) =>
      checkInVoucher(getDb(), { id: auth!.user.id, requestId }, params.code, idempotencyKey!, body.acknowledgedShortenedMinutes),
  });
}
