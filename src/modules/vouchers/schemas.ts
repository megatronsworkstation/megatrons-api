import { z } from 'zod';
import { validateDateRanges } from '../../lib/list-filters.js';
import {
  BusinessDate,
  Id,
  PageQuery,
  PlanSnapshotSchema,
  PurchaseStatus,
  Timestamp,
  UserRef,
  VoucherStatus,
} from '../../http/schemas.js';
import { VoucherSummary } from '../purchases/schemas.js';

export const Voucher = VoucherSummary.extend({
  purchaseId: Id,
  purchaseStatus: PurchaseStatus,
  plan: PlanSnapshotSchema,
  usageSessionId: Id.nullable(),
  revocationReason: z.string().nullable(),
}).meta({ id: 'Voucher' });

export const VoucherDetail = Voucher.extend({
  code: z
    .string()
    .nullable()
    .meta({ description: 'Full code; shown for UNUSED and REDEEMED vouchers' }),
  note: z.string().meta({
    example: 'Payment will be verified when you check in.',
    description: 'Status explanation for display (§12.1)',
  }),
}).meta({ id: 'VoucherDetail' });

export const IdOrCodeParams = z.object({
  idOrCode: z
    .string()
    .trim()
    .min(4)
    .max(64)
    .meta({ description: 'Voucher id, or the code as typed/scanned' }),
});

export const ListMyVouchersQuery = PageQuery.extend({ status: VoucherStatus.optional() });

export const AdminVoucher = Voucher.extend({ customer: UserRef }).meta({ id: 'AdminVoucher' });

export const AdminVoucherDetail = AdminVoucher.extend({
  history: z.array(
    z.object({
      at: Timestamp,
      event: z.enum(['ISSUED', 'RESENT', 'REDEEMED', 'REVOKED']),
      by: UserRef.nullable(),
      reason: z.string().nullable(),
    }),
  ),
}).meta({ id: 'AdminVoucherDetail' });

export const AdminListVouchersQuery = PageQuery.extend({
  status: VoucherStatus.optional(),
  userId: Id.optional(),
  planId: Id.optional(),
  issuedFrom: BusinessDate.optional(),
  issuedTo: BusinessDate.optional(),
}).superRefine(validateDateRanges(['issuedFrom', 'issuedTo']));
