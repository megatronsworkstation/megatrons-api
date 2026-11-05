import { z } from 'zod';
import { config } from '../../config/index.js';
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
  SessionStatus,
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
    purgedAt: Timestamp.nullable().meta({
      description:
        'Set when receipt cleanup deleted the file, some time after the pass ended. The details stay; the download link answers NOT_FOUND.',
    }),
  })
  .meta({ id: 'ReceiptMeta' });

export const ReceiptReview = z
  .object({
    outcome: z.enum(['VERIFIED', 'REJECTED']),
    reason: z.string().nullable(),
    reviewedBy: UserRef.nullable(),
    reviewedAt: Timestamp.nullable(),
  })
  .meta({
    id: 'ReceiptReview',
    description:
      'How staff reviewed this receipt version. Kept after the customer sends a new receipt, so earlier rejections stay visible.',
  });

export const AdminReceiptMeta = ReceiptMeta.extend({
  checksum: z.string(),
  duplicateOf: z.array(z.object({ purchaseId: Id, receiptId: Id })).meta({
    description:
      'Other purchases with an identical file. Evidence only; the bank check decides (§5.8).',
  }),
  review: ReceiptReview.nullable().optional(),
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
    paymentReference: z.string(),
    latestReceipt: ReceiptMeta.nullable(),
    submittedAt: Timestamp.nullable(),
    reviewedAt: Timestamp.nullable(),
    rejectionReason: z
      .string()
      .nullable()
      .meta({ description: 'Customer-facing reason when REJECTED or CANCELLED' }),
    usageSessionId: Id.nullable(),
    sessionStatus: SessionStatus.nullable()
      .optional()
      .meta({ description: 'Effective status of the pass started from this purchase' }),
    receiptNo: z.number().int().positive().nullable().optional(),
    createdAt: Timestamp,
  })
  .meta({ id: 'Purchase' });


export const ReceiptLineItem = z.object({
  tag: z.string(),
  title: z.string(),
  detail: z.string().nullable(),
}).meta({ id: 'ReceiptLineItem' });

export const ReceiptData = z.object({
  receiptNo: z.number().int().positive(),
  receiptNumber: z.string().meta({ description: 'Formatted receipt number e.g. MW-000123' }),
  bookedFor: z.string().nullable(),
  customerName: z.string(),
  customerEmail: z.string().nullable(),
  customerPhone: z.string().nullable().optional(),
  amount: z.number().meta({ description: 'Amount in Naira' }),
  amountKobo: z.number(),
  discountAmount: z.number().nullable(),
  voucherPercentOff: z.number().nullable(),
  summary: z.string().nullable(),
  items: z.array(ReceiptLineItem),
  seatPackage: z.string().nullable(),
  senderName: z.string(),
  senderBank: z.string().nullable(),
  method: z.enum(['transfer', 'cash', 'pos']),
  sessionId: z.string().nullable(),
  reference: z.string().nullable(),
  paidAt: Timestamp,
}).meta({ id: 'ReceiptData' });

export const PurchaseDetail = Purchase.extend({
  receipts: z.array(ReceiptMeta).meta({ description: 'All versions, newest first' }),
  canUploadReceipt: z.boolean(),
}).meta({ id: 'PurchaseDetail' });

export const StartPurchaseBody = z.object({ planId: Id });

export const CheckoutBody = z.object({
  items: z
    .array(
      z.object({
        planId: Id,
        quantity: z.number().int().positive().max(100).default(1),
      }),
    )
    .min(1)
    .max(100),
  paymentReference: z.string().trim().min(1).max(100).optional().meta({
    description: 'Reference the customer used on the transfer. Generated when omitted.',
  }),
});

const ReceiptFile = z.string().meta({
  format: 'binary',
  description: 'JPEG, PNG or PDF, at most 4 MiB. The declared type must match the file content.',
});

export const CheckoutForm = z
  .object({
    receipt: ReceiptFile,
    items: z.string().meta({
      description: 'JSON array of `{ planId, quantity }`, 1 to 100 passes in total',
      example: '[{"planId":"0192…","quantity":2}]',
    }),
    paymentReference: z.string().max(100).optional().meta({
      description: 'Reference the customer used on the transfer. Generated when omitted.',
    }),
  })
  .meta({ id: 'CheckoutForm' });

export const ReceiptForm = z.object({ receipt: ReceiptFile }).meta({ id: 'ReceiptForm' });

export const CheckoutResult = z.object({
  paymentReference: z.string(),
  totalAmountKobo: Kobo,
  paymentInstructions: PaymentInstructions,
  purchases: z.array(PurchaseDetail),
});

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

export const ListMyPurchasesQuery = PageQuery.extend({
  status: PurchaseStatus.optional(),
  createdFrom: BusinessDate.optional(),
  createdTo: BusinessDate.optional(),
});

export const ReceiptParams = z.object({ id: Id, receiptId: Id });

export const SignedUrl = z.object({ url: z.url(), expiresAt: Timestamp }).meta({
  id: 'SignedUrl',
  description: 'Short-lived download link (Content-Disposition: attachment)',
});

// ---- Admin ----

export const DeskSale = z
  .object({
    id: Id,
    paymentMethod: z.enum(['CASH', 'TRANSFER', 'POS']),
    amountReceivedKobo: Kobo,
    changeGivenKobo: z.int().nonnegative(),
    transactionReference: z.string().nullable(),
    soldBy: UserRef,
    soldAt: Timestamp,
  })
  .meta({ id: 'DeskSale', description: 'Set when staff sold this pass at the desk' });

export const AdminPurchase = Purchase.extend({
  customer: UserRef,
  paymentReference: z.string(),
  latestReceipt: AdminReceiptMeta.nullable(),
  hasDuplicateReceipt: z.boolean(),
  deskSale: DeskSale.nullable().optional(),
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
    .optional()
    .meta({ description: 'Customer name/email or payment reference' }),
  submittedFrom: BusinessDate.optional(),
  submittedTo: BusinessDate.optional(),
  reviewedFrom: BusinessDate.optional(),
  reviewedTo: BusinessDate.optional(),
  sort: z.enum(['createdAt', 'submittedAt', 'reviewedAt']).default('submittedAt'),
});

export const RejectPurchaseBody = z.object({
  reviewedReceiptId: Id.optional().meta({
    description: 'Receipt version the admin looked at; must still be the latest',
  }),
  reason: Reason.optional().meta({ description: 'Shown to the customer' }),
});

export const VerifyPurchaseBody = z.object({
  reviewedReceiptId: Id.optional().meta({
    description: 'Receipt version the admin looked at; must still be the latest',
  }),
  verifiedPaymentReference: z.string().trim().min(4).max(100).optional(),
});

export const SubmitReceiptBody = z.object({ uploadId: Id });
