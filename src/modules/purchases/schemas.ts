import { z } from 'zod';
import { config } from '../../config/index.js';
import { validateDateRanges } from '../../lib/list-filters.js';
import {
  BusinessDate,
  Currency,
  Id,
  Kobo,
  PageQuery,
  PaymentInstructions,
  PlanSnapshotSchema,
  PurchaseStatus,
  Reason,
  Timestamp,
  UserRef,
  VoucherStatus,
} from '../../http/schemas.js';

export const ReceiptContentType = z.enum(['image/jpeg', 'image/png', 'application/pdf']);

export const ReceiptMeta = z
  .object({
    id: Id,
    version: z.int().positive(),
    originalFilename: z.string().nullable(),
    contentType: ReceiptContentType,
    sizeBytes: z.int(),
    uploadedAt: Timestamp,
  })
  .meta({ id: 'ReceiptMeta' });

export const AdminReceiptMeta = ReceiptMeta.extend({
  checksum: z.string(),
  duplicateOf: z
    .array(z.object({ purchaseId: Id, receiptId: Id }))
    .meta({
      description:
        'Other purchases with an identical file. Evidence only; the bank check decides (§5.8).',
    }),
}).meta({ id: 'AdminReceiptMeta' });

export const VoucherSummary = z
  .object({
    id: Id,
    status: VoucherStatus,
    codeHint: z.string().meta({ description: 'Last 4 characters of the code' }),
    issuedAt: Timestamp,
    redeemedAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
  })
  .meta({ id: 'VoucherSummary' });

export const Purchase = z
  .object({
    id: Id,
    status: PurchaseStatus,
    plan: PlanSnapshotSchema,
    expectedAmountKobo: Kobo,
    currency: Currency,
    paymentInstructions: PaymentInstructions,
    latestReceipt: ReceiptMeta.nullable(),
    voucher: VoucherSummary.nullable(),
    submittedAt: Timestamp.nullable(),
    reviewedAt: Timestamp.nullable(),
    rejectionReason: z
      .string()
      .nullable()
      .meta({ description: 'Customer-facing reason when REJECTED or CANCELLED' }),
    usageSessionId: Id.nullable(),
    createdAt: Timestamp,
  })
  .meta({ id: 'Purchase' });

export const PurchaseDetail = Purchase.extend({
  receipts: z.array(ReceiptMeta).meta({ description: 'All versions, newest first' }),
  canUploadReceipt: z.boolean(),
}).meta({ id: 'PurchaseDetail' });

export const StartPurchaseBody = z.object({ planId: Id });

export const CreateUploadUrlBody = z.object({
  filename: z.string().trim().min(1).max(200),
  contentType: ReceiptContentType,
  sizeBytes: z.int().positive().max(config.uploads.maxBytes),
});

export const UploadUrl = z
  .object({
    uploadId: Id,
    uploadUrl: z.url(),
    method: z.literal('PUT'),
    headers: z
      .record(z.string(), z.string())
      .meta({ description: 'Send these headers with the PUT' }),
    expiresAt: Timestamp,
  })
  .meta({ id: 'UploadUrl' });

export const SubmitReceiptBody = z.object({ uploadId: Id });

export const VoucherIssued = z
  .object({
    purchase: PurchaseDetail,
    voucher: VoucherSummary.extend({ code: z.string() }),
    isFirstReceipt: z.boolean(),
    message: z
      .string()
      .meta({
        example: 'Your voucher has been issued. Payment will be verified when you check in.',
      }),
  })
  .meta({ id: 'ReceiptSubmitted' });

export const ListMyPurchasesQuery = PageQuery.extend({
  status: PurchaseStatus.optional(),
  createdFrom: BusinessDate.optional(),
  createdTo: BusinessDate.optional(),
}).refine((query) => !query.createdFrom || !query.createdTo || query.createdFrom <= query.createdTo, {
  path: ['createdTo'], message: 'Must be on or after createdFrom',
});

export const ReceiptParams = z.object({ id: Id, receiptId: Id });

export const SignedUrl = z
  .object({ url: z.url(), expiresAt: Timestamp })
  .meta({
    id: 'SignedUrl',
    description: 'Short-lived download link (Content-Disposition: attachment)',
  });

// ---- Admin ----

export const AdminPurchase = Purchase.extend({
  customer: UserRef,
  paymentReference: z.string(),
  latestReceipt: AdminReceiptMeta.nullable(),
  hasDuplicateReceipt: z.boolean(),
}).meta({ id: 'AdminPurchase' });

export const PurchaseReview = z
  .object({
    reviewedBy: UserRef.nullable(),
    reviewedAt: Timestamp.nullable(),
    reviewedReceiptId: Id.nullable(),
    reason: z.string().nullable(),
    verifiedPaymentReference: z.string().nullable(),
    verifiedPaymentDestinationId: z.string().nullable(),
    verifiedAmountKobo: Kobo.nullable(),
  })
  .meta({ id: 'PurchaseReview' });

export const AdminPurchaseDetail = AdminPurchase.extend({
  receipts: z.array(AdminReceiptMeta),
  review: PurchaseReview,
}).meta({ id: 'AdminPurchaseDetail' });

export const AdminListPurchasesQuery = PageQuery.extend({
  status: PurchaseStatus.optional(),
  userId: Id.optional(),
  planId: Id.optional(),
  search: z
    .string()
    .trim()
    .max(100)
    .refine((value) => !value.includes('\0'))
    .optional()
    .meta({ description: 'Customer name/email or payment reference' }),
  submittedFrom: BusinessDate.optional(),
  submittedTo: BusinessDate.optional(),
  reviewedFrom: BusinessDate.optional(),
  reviewedTo: BusinessDate.optional(),
  sort: z.enum(['createdAt', 'submittedAt', 'reviewedAt']).default('submittedAt'),
}).superRefine(validateDateRanges(['submittedFrom', 'submittedTo'], ['reviewedFrom', 'reviewedTo']));

export const RejectPurchaseBody = z.object({
  reviewedReceiptId: Id.meta({
    description: 'Receipt version the admin looked at; must still be the latest',
  }),
  reason: Reason.refine((value) => !value.includes('\0')).meta({ description: 'Shown to the customer' }),
});

export const VerifyPurchaseBody = z.object({
  reviewedReceiptId: Id.meta({
    description: 'Receipt version the admin looked at; must still be the latest',
  }),
  verifiedPaymentReference: z.string().trim().min(3).max(120).refine((value) => !value.includes('\0'))
    .meta({ description: 'The incoming bank transfer reference checked by the admin' }),
  verifiedPaymentDestinationId: z.string().trim().min(1).max(80)
    .meta({ description: 'Receiving account ID from configuration or this purchase’s saved payment instructions' }),
  verifiedAmountKobo: Kobo.meta({ description: 'Amount confirmed against the bank transfer' }),
});
