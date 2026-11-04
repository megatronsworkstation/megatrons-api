import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, tsz, updatedAt } from './_shared.js';
import { deskPaymentMethod, purchaseStatus } from './enums.js';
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
    receiptNo: serial('receipt_no').notNull().unique(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('purchase_sessions_payment_reference_idx').on(t.paymentReference),
    index('purchase_sessions_verified_payment_idx').on(
      t.verifiedPaymentDestinationId,
      t.verifiedPaymentReference,
    ),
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
    purchaseSessionId: uuid('purchase_session_id').references(
      (): AnyPgColumn => purchaseSessions.id,
    ),
    version: integer('version').notNull(),
    /** Null once the file is purged (see purgedAt); the row and its metadata stay. */
    storageKey: text('storage_key'),
    originalFilename: text('original_filename'),
    detectedContentType: text('detected_content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    /** sha256 hex. Matching checksums across purchases are flagged for staff (§5.8). */
    checksum: text('checksum').notNull(),
    uploadedBy: uuid('uploaded_by')
      .notNull()
      .references(() => users.id),
    uploadedAt: tsz('uploaded_at').notNull().defaultNow(),
    /** Outcome of the staff review of this version. Kept when the customer sends a new one. */
    reviewOutcome: text('review_outcome'),
    reviewReason: text('review_reason'),
    reviewedBy: uuid('reviewed_by').references(() => users.id),
    reviewedAt: tsz('reviewed_at'),
    /** When the file was deleted by receipt cleanup after the pass ended. */
    purgedAt: tsz('purged_at'),
  },
  (t) => [
    index('purchase_receipts_version_idx').on(t.purchaseSessionId, t.version),
    index('purchase_receipts_checksum_idx').on(t.checksum),
    check(
      'purchase_receipts_file_or_purged',
      sql`(${t.storageKey} is null) = (${t.purgedAt} is not null)`,
    ),
    check(
      'purchase_receipts_review_outcome',
      sql`${t.reviewOutcome} is null or ${t.reviewOutcome} in ('VERIFIED', 'REJECTED')`,
    ),
  ],
);

/**
 * Presigned direct-to-storage uploads awaiting submission (Vercel's 4.5 MB body limit
 * rules out proxying 10 MB receipts through the API). Unclaimed rows and their
 * temporary objects are cleaned up by the cron task.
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

/** Durable journal for remote writes, including ambiguous PUT/commit outcomes. */
export const receiptObjects = pgTable('receipt_objects', {
  storageKey: text('storage_key').primaryKey(),
  expiresAt: tsz('expires_at').notNull(),
  createdAt: createdAt(),
});

/** A walk-in sale recorded by staff at the desk: who sold it and how it was paid. */
export const deskSales = pgTable(
  'desk_sales',
  {
    id: id(),
    purchaseSessionId: uuid('purchase_session_id')
      .notNull()
      .unique()
      .references(() => purchaseSessions.id),
    soldBy: uuid('sold_by')
      .notNull()
      .references(() => users.id),
    paymentMethod: deskPaymentMethod('payment_method').notNull(),
    amountReceivedKobo: bigint('amount_received_kobo', { mode: 'number' }).notNull(),
    /** Cash handed back when a customer paid more than the price. */
    changeGivenKobo: bigint('change_given_kobo', { mode: 'number' }).notNull().default(0),
    /** Bank or POS transaction reference; required unless paid in cash. */
    transactionReference: text('transaction_reference'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('desk_sales_reference_uq').on(t.paymentMethod, t.transactionReference),
    index('desk_sales_sold_by_idx').on(t.soldBy, t.createdAt),
    check(
      'desk_sales_reference_required',
      sql`${t.paymentMethod} = 'CASH' or ${t.transactionReference} is not null`,
    ),
    check(
      'desk_sales_amounts_valid',
      sql`${t.amountReceivedKobo} > 0 and ${t.changeGivenKobo} >= 0`,
    ),
  ],
);

/** Immutable audit log of Nomba webhook deliveries. */
export const nombaEvents = pgTable(
  'nomba_events',
  {
    id: id(),
    eventType: text('event_type'),
    transactionId: text('transaction_id'),
    status: text('status'),
    amount: integer('amount'),
    receivedSignature: text('received_signature'),
    signatureValid: boolean('signature_valid'),
    processed: boolean('processed').notNull().default(false),
    raw: text('raw').notNull(),
    receivedAt: createdAt(),
  },
  (t) => [
    index('nomba_events_transaction_id_idx').on(t.transactionId),
    index('nomba_events_received_at_idx').on(t.receivedAt),
  ],
);

/** Canonical record of incoming Nomba bank transfers. */
export const nombaIncomingPayments = pgTable(
  'nomba_incoming_payments',
  {
    transactionId: text('transaction_id').primaryKey(),
    eventType: text('event_type'),
    transactionType: text('transaction_type'),
    amount: integer('amount'),
    senderName: text('sender_name'),
    senderAccountNumber: text('sender_account_number'),
    senderBankName: text('sender_bank_name'),
    senderBankCode: text('sender_bank_code'),
    orderReference: text('order_reference'),
    narration: text('narration'),
    paidAt: tsz('paid_at'),
    reconciledAt: tsz('reconciled_at'),
    reconciledPaymentReference: text('reconciled_payment_reference'),
    firstSeenAt: createdAt(),
    lastSeenAt: updatedAt(),
  },
  (t) => [
    index('nomba_incoming_sender_account_idx').on(t.senderAccountNumber),
    index('nomba_incoming_paid_at_idx').on(t.paidAt),
    index('nomba_incoming_order_ref_idx').on(t.orderReference),
  ],
);
