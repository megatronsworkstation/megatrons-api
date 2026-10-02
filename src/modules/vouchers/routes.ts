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
}
