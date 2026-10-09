import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, tsz, updatedAt } from './_shared.js';
import { purchaseStatus, voucherStatus } from './enums.js';
import { plans } from './catalog.js';
import { users } from './users.js';
import type { PaymentInstructionSnapshot, PlanSnapshot } from '../../types/snapshots.js';

/** §5.7 — "purchase session". */
export const purchaseSessions = pgTable(
  'purchase_sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id),
    planSnapshot: jsonb('plan_snapshot').$type<PlanSnapshot>().notNull(),
    paymentInstructionSnapshot: jsonb('payment_instruction_snapshot')
      .$type<PaymentInstructionSnapshot>()
      .notNull(),
    /** Customer-facing transfer reference, e.g. MGT-7K3Q9P. */
    paymentReference: text('payment_reference').notNull(),
    expectedAmountKobo: bigint('expected_amount_kobo', { mode: 'number' }).notNull(),
    currency: text('currency').notNull().default('NGN'),
    status: purchaseStatus('status').notNull().default('AWAITING_RECEIPT'),
    latestReceiptId: uuid('latest_receipt_id').references((): AnyPgColumn => purchaseReceipts.id),
    /** First receipt submission time. */
    submittedAt: tsz('submitted_at'),
    reviewedBy: uuid('reviewed_by').references(() => users.id),
    reviewedAt: tsz('reviewed_at'),
    reviewedReceiptId: uuid('reviewed_receipt_id').references(
      (): AnyPgColumn => purchaseReceipts.id,
    ),
    reviewReason: text('review_reason'),
    verifiedPaymentReference: text('verified_payment_reference'),
    /** Id of a payment destination from megatron.config.ts. */
    verifiedPaymentDestinationId: text('verified_payment_destination_id'),
    verifiedAmountKobo: bigint('verified_amount_kobo', { mode: 'number' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('purchase_sessions_payment_reference_uq').on(t.paymentReference),
    // §10.1 — one incoming bank transfer supports at most one approved purchase.
    uniqueIndex('purchase_sessions_verified_payment_uq')
      .on(t.verifiedPaymentDestinationId, t.verifiedPaymentReference)
      .where(sql`${t.verifiedPaymentReference} is not null`),
    index('purchase_sessions_user_idx').on(t.userId, t.createdAt, t.id),
    index('purchase_sessions_status_idx').on(t.status, t.submittedAt, t.id),
    check('purchase_sessions_amount_positive', sql`${t.expectedAmountKobo} > 0`),
  ],
);

/** §5.8 — immutable receipt versions. */
export const purchaseReceipts = pgTable(
  'purchase_receipts',
  {
    id: id(),
    purchaseSessionId: uuid('purchase_session_id')
      .notNull()
      .references((): AnyPgColumn => purchaseSessions.id),
    version: integer('version').notNull(),
    storageKey: text('storage_key').notNull(),
    originalFilename: text('original_filename'),
    detectedContentType: text('detected_content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    /** sha256 hex. Matching checksums across purchases are flagged for staff (§5.8). */
    checksum: text('checksum').notNull(),
    uploadedBy: uuid('uploaded_by')
      .notNull()
      .references(() => users.id),
    uploadedAt: tsz('uploaded_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('purchase_receipts_version_uq').on(t.purchaseSessionId, t.version),
    index('purchase_receipts_checksum_idx').on(t.checksum),
  ],
);

/**
 * Retained schema for the earlier direct-upload contract. Current receipt routes
 * use bounded multipart uploads and do not create or consume these rows.
 * Any legacy unclaimed objects still require a maintenance job.
 */
export const receiptUploads = pgTable(
  'receipt_uploads',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    purchaseSessionId: uuid('purchase_session_id')
      .notNull()
      .references(() => purchaseSessions.id),
    tmpStorageKey: text('tmp_storage_key').notNull(),
    originalFilename: text('original_filename'),
    declaredContentType: text('declared_content_type').notNull(),
    expiresAt: tsz('expires_at').notNull(),
    consumedAt: tsz('consumed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('receipt_uploads_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.consumedAt} is null`),
  ],
);

/** Durable journal created before multipart PUT; removed with the receipt commit. */
export const receiptObjectReservations = pgTable('receipt_object_reservations', {
  id: id(),
  storageKey: text('storage_key').notNull(),
  expiresAt: tsz('expires_at').notNull(),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('receipt_object_reservations_key_uq').on(t.storageKey),
  index('receipt_object_reservations_expiry_idx').on(t.expiresAt),
]);

/** §5.9 — one voucher per purchase; no expiry field by design. */
export const vouchers = pgTable(
  'vouchers',
  {
    id: id(),
    purchaseSessionId: uuid('purchase_session_id')
      .notNull()
      .references(() => purchaseSessions.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** Keyed hash of the normalized code, used for lookup. */
    codeHash: text('code_hash').notNull(),
    /** AES-256-GCM ciphertext for authorized display and resending. */
    encryptedCode: text('encrypted_code').notNull(),
    /** Last 4 characters, safe for lists and logs. */
    codeHint: text('code_hint').notNull(),
    status: voucherStatus('status').notNull().default('UNUSED'),
    issuedAt: tsz('issued_at').notNull().defaultNow(),
    redeemedAt: tsz('redeemed_at'),
    revokedAt: tsz('revoked_at'),
    revokedBy: uuid('revoked_by').references(() => users.id),
    revocationReason: text('revocation_reason'),
  },
  (t) => [
    uniqueIndex('vouchers_purchase_uq').on(t.purchaseSessionId),
    uniqueIndex('vouchers_code_hash_uq').on(t.codeHash),
    index('vouchers_user_idx').on(t.userId, t.issuedAt, t.id),
    index('vouchers_status_idx').on(t.status, t.issuedAt, t.id),
  ],
);
