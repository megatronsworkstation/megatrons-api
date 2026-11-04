import { enqueue } from '../notifications/service.js';
import { recordAdminAction } from '../../lib/audit.js';
import { ordersPaidWith } from './payment-reuse.js';
import { receiptStorage } from '../../lib/storage.js';
import { and, eq, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import multer from 'multer';
import type { HandlerContext } from '../../http/route.js';
import { config } from '../../config/index.js';
import { getDb, type Executor, type Tx } from '../../db/client.js';
import {
  deskSales,
  nombaIncomingPayments,
  plans,
  planTypes,
  purchaseReceipts,
  purchaseSessions,
  receiptObjects,
  usageSessions,
  users,
} from '../../db/schema/index.js';
import { sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { runIdempotent } from '../../lib/idempotency.js';
import { emitAdminEvent, emitCustomerEvent } from '../../lib/events.js';
import { scheduleMockAutoVerification } from '../webhooks/mock-auto-trigger.js';
import { CheckoutBody, PurchaseDetail, AdminPurchaseDetail } from './schemas.js';

// Leave headroom below Vercel's request body limit for the multipart envelope.
export const RECEIPT_MAX_BYTES = Math.min(config.uploads.maxBytes, 4 * 1024 * 1024);
type Context = HandlerContext<any, any, any>;

/** Orders that take a (new) receipt. A rejected order goes back to review; VERIFIED and CANCELLED stay locked. */
const RECEIPT_OPEN_STATUSES: string[] = ['AWAITING_RECEIPT', 'PENDING_VERIFICATION', 'REJECTED'];

/** Records a staff review on the receipt version it looked at, unless that version has one. */
export async function recordReceiptReview(
  db: Executor,
  receiptId: string | null,
  review: {
    outcome: 'VERIFIED' | 'REJECTED';
    reason: string | null;
    by: string | null;
    at: Date | null;
  },
) {
  if (!receiptId) return;
  await db
    .update(purchaseReceipts)
    .set({
      reviewOutcome: review.outcome,
      reviewReason: review.reason,
      reviewedBy: review.by,
      reviewedAt: review.at,
    })
    .where(and(eq(purchaseReceipts.id, receiptId), isNull(purchaseReceipts.reviewOutcome)));
}

/** The customer app sends `receipt`; `file` is accepted too. Exactly one file per request. */
export const RECEIPT_FIELDS = ['receipt', 'file'] as const;

const RECEIPT_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
const SIGNATURES: Array<{ type: (typeof RECEIPT_TYPES)[number]; magic: Buffer }> = [
  { type: 'image/png', magic: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { type: 'image/jpeg', magic: Buffer.from([0xff, 0xd8, 0xff]) },
  { type: 'application/pdf', magic: Buffer.from('%PDF-') },
];
/** Declared types some browsers send for the same formats. */
const TYPE_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
};

/** Content type from the file's leading bytes, or null for anything else. */
export function sniffReceiptType(bytes: Buffer) {
  return SIGNATURES.find((s) => bytes.subarray(0, s.magic.length).equals(s.magic))?.type ?? null;
}

async function fileInput(ctx: Context) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: RECEIPT_MAX_BYTES,
      files: 1,
      fields: 2,
      fieldSize: 100_000,
    },
  }).fields(RECEIPT_FIELDS.map((name) => ({ name, maxCount: 1 })));
  await new Promise<void>((resolve, reject) =>
    upload(ctx.req, ctx.res, (error) => {
      if (!error) return resolve();
      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        const mib = (RECEIPT_MAX_BYTES / 1024 / 1024).toFixed(0);
        return reject(new AppError('PAYLOAD_TOO_LARGE', `Receipt must be ${mib} MB or smaller.`));
      }
      reject(new AppError('VALIDATION_ERROR', 'Invalid receipt upload.'));
    }),
  );
  const files = ctx.req.files as Record<string, Express.Multer.File[] | undefined> | undefined;
  const file = RECEIPT_FIELDS.map((name) => files?.[name]?.[0]).find(Boolean);
  if (!file?.buffer.length) throw new AppError('VALIDATION_ERROR', 'A receipt file is required.');
  const declared = TYPE_ALIASES[file.mimetype] ?? file.mimetype;
  const type = sniffReceiptType(file.buffer);
  // The declared type and the bytes must agree, and the type must be allowed in config.
  if (!type || type !== declared || !config.uploads.allowedTypes.includes(type))
    throw new AppError('VALIDATION_ERROR', 'Receipt content must match its JPEG, PNG or PDF type.');
  return { file, type, checksum: sha256Hex(file.buffer) };
}

function requireProfile(ctx: Context) {
  if (!ctx.auth!.user.name || !ctx.auth!.user.phone) {
    throw new AppError('VALIDATION_ERROR', 'Complete your name and phone before purchasing.');
  }
}

async function keyed<T>(
  ctx: Context,
  operation: string,
  payload: unknown,
  status: number,
  write: (tx: Tx) => Promise<T>,
) {
  return (
    await runIdempotent(
      getDb(),
      {
        actorId: ctx.auth!.user.id,
        operation,
        key: ctx.idempotencyKey!,
        payload,
      },
      async (tx) => ({ status, body: await write(tx) }),
    )
  ).body;
}

export async function terms(db: Executor, planId: string) {
  const [plan] = await db.select().from(plans).where(eq(plans.id, planId)).for('share');
  if (!plan) throw new AppError('NOT_FOUND', 'Plan not found.');
  if (plan.status !== 'ACTIVE') throw new AppError('PLAN_UNAVAILABLE', 'Plan is archived.');
  const [type] = await db.select().from(planTypes).where(eq(planTypes.name, plan.tier));
  return {
    planId: plan.id,
    title: plan.title,
    icon: plan.icon,
    color: plan.color,
    priceKobo: plan.priceKobo,
    currency: 'NGN' as const,
    durationValue: plan.durationValue,
    durationUnit: plan.durationUnit,
    dayCountingMode: plan.dayCountingMode,
    perks: (type?.perks ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => ({ key: s, label: s })),
  };
}

function instructions(reference: string, amount: number) {
  const destination = config.paymentDestinations.find((d) => d.active);
  if (!destination)
    throw new AppError('INTERNAL_ERROR', 'No active payment destination configured.');
  return {
    destinationId: destination.id,
    bankName: destination.bankName,
    accountName: destination.accountName,
    accountNumber: destination.accountNumber,
    paymentReference: reference,
    amountKobo: amount,
    currency: 'NGN' as const,
  };
}

const paymentRef = () => `MGT-${crypto.randomUUID()}`;
const receiptMeta = (r: typeof purchaseReceipts.$inferSelect) => ({
  id: r.id,
  version: r.version,
  originalFilename: r.originalFilename,
  contentType: r.detectedContentType,
  sizeBytes: r.sizeBytes,
  uploadedAt: r.uploadedAt.toISOString(),
  purgedAt: r.purgedAt?.toISOString() ?? null,
});

export async function purchaseDetail(db: Executor, p: typeof purchaseSessions.$inferSelect) {
  // A checkout receipt can be shared by every item in the same order.
  const order = await db
    .select({ id: purchaseSessions.id })
    .from(purchaseSessions)
    .where(
      and(
        eq(purchaseSessions.userId, p.userId),
        eq(purchaseSessions.paymentReference, p.paymentReference),
      ),
    );
  const receipts = await db
    .select()
    .from(purchaseReceipts)
    .where(
      inArray(
        purchaseReceipts.purchaseSessionId,
        order.map((row) => row.id),
      ),
    );
  const [session] = await db
    .select({
      id: usageSessions.id,
      status: usageSessions.status,
      expiresAt: usageSessions.expiresAt,
      daysUsed: usageSessions.daysUsed,
    })
    .from(usageSessions)
    .where(eq(usageSessions.purchaseSessionId, p.id));
  let latest = receipts.find((r) => r.id === p.latestReceiptId);
  if (!latest && p.latestReceiptId) {
    [latest] = await db
      .select()
      .from(purchaseReceipts)
      .where(eq(purchaseReceipts.id, p.latestReceiptId));
    if (latest) receipts.push(latest);
  }
  let sessionStatus = session?.status ?? null;
  if (session && session.status === 'ACTIVE') {
    const isExpired =
      (session.expiresAt && session.expiresAt <= new Date()) ||
      (p.planSnapshot.durationUnit === 'DAYS' &&
        (session.daysUsed ?? 0) >= p.planSnapshot.durationValue);
    if (isExpired) {
      sessionStatus = 'EXPIRED';
      await db
        .update(usageSessions)
        .set({ status: 'EXPIRED' })
        .where(eq(usageSessions.id, session.id));
    }
  }
  return PurchaseDetail.parse({
    id: p.id,
    status: p.status,
    plan: p.planSnapshot,
    expectedAmountKobo: p.expectedAmountKobo,
    currency: p.currency,
    paymentInstructions: p.paymentInstructionSnapshot,
    paymentReference: p.paymentReference,
    latestReceipt: latest ? receiptMeta(latest) : null,
    submittedAt: p.submittedAt?.toISOString() ?? null,
    reviewedAt: p.reviewedAt?.toISOString() ?? null,
    rejectionReason: p.reviewReason,
    usageSessionId: session?.id ?? null,
    sessionStatus,
    receiptNo: p.receiptNo ?? null,
    createdAt: p.createdAt.toISOString(),
    receipts: receipts.sort((a, b) => b.version - a.version).map(receiptMeta),
    canUploadReceipt: RECEIPT_OPEN_STATUSES.includes(p.status),
  });
}

export async function startPurchase(ctx: Context) {
  requireProfile(ctx);
  return keyed(ctx, 'startPlanPurchase', ctx.body, 201, async (tx) => {
    const [buyer] = await tx
      .select()
      .from(users)
      .where(eq(users.id, ctx.auth!.user.id))
      .for('update');
    if (buyer!.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'Account is inactive.');
    const plan = await terms(tx, ctx.body.planId);
    const reference = paymentRef();
    const [p] = await tx
      .insert(purchaseSessions)
      .values({
        userId: ctx.auth!.user.id,
        planId: plan.planId,
        planSnapshot: plan,
        expectedAmountKobo: plan.priceKobo,
        paymentReference: reference,
        paymentInstructionSnapshot: instructions(reference, plan.priceKobo),
      })
      .returning();
    return purchaseDetail(tx, p!);
  });
}

export async function checkoutPurchases(ctx: Context) {
  requireProfile(ctx);
  let raw: unknown;
  if (ctx.req.is('application/json')) {
    raw = ctx.body?.items ?? ctx.req.body?.items;
  } else {
    try {
      raw = typeof ctx.req.body?.items === 'string' ? JSON.parse(ctx.req.body.items) : (ctx.body?.items ?? ctx.req.body?.items);
    } catch {
      throw new AppError('VALIDATION_ERROR', 'Invalid checkout items.');
    }
  }
  const parsed = CheckoutBody.safeParse({ items: raw });
  if (!parsed.success || parsed.data.items.reduce((sum, i) => sum + i.quantity, 0) > 100) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Checkout requires 1 to 100 items with positive integer quantities.',
    );
  }
  const requestedRef: unknown = ctx.body?.paymentReference ?? ctx.req.body?.paymentReference;
  if (
    requestedRef !== undefined &&
    (typeof requestedRef !== 'string' || !requestedRef.trim() || requestedRef.length > 100)
  ) {
    throw new AppError('VALIDATION_ERROR', 'Invalid payment reference.');
  }

  return keyed(
    ctx,
    'checkoutPlanPurchases',
    {
      ...parsed.data,
      requestedRef,
    },
    201,
    async (tx) => {
      const [buyer] = await tx
        .select()
        .from(users)
        .where(eq(users.id, ctx.auth!.user.id))
        .for('update');
      if (buyer!.status !== 'ACTIVE')
        throw new AppError('ACCOUNT_INACTIVE', 'Account is inactive.');
      const snapshots = new Map<string, Awaited<ReturnType<typeof terms>>>();
      for (const id of [...new Set(parsed.data.items.map((i) => i.planId))].sort())
        snapshots.set(id, await terms(tx, id));
      const total = parsed.data.items.reduce(
        (sum, item) => sum + snapshots.get(item.planId)!.priceKobo * item.quantity,
        0,
      );
      if (!Number.isSafeInteger(total))
        throw new AppError('VALIDATION_ERROR', 'Checkout amount is too large.');
      const reference = (requestedRef as string) || paymentRef();
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${ctx.auth!.user.id + reference}, 0))`,
      );
      const [existing] = await tx
        .select()
        .from(purchaseSessions)
        .where(
          and(
            eq(purchaseSessions.userId, ctx.auth!.user.id),
            eq(purchaseSessions.paymentReference, reference),
          ),
        );
      if (existing)
        throw new AppError('INVALID_STATE', 'This payment reference already belongs to an order.');
      const payment = instructions(reference, total);

      // Check if a matching Nomba bank transfer already arrived
      const [nombaMatch] = await tx
        .select()
        .from(nombaIncomingPayments)
        .where(
          and(
            or(
              ilike(nombaIncomingPayments.orderReference, reference),
              ilike(nombaIncomingPayments.narration, `%${reference}%`),
            ),
            isNull(nombaIncomingPayments.reconciledAt),
          ),
        );

      const isAlreadyVerified = !!nombaMatch && (nombaMatch.amount ?? 0) * 100 >= total;
      const initialStatus = isAlreadyVerified ? 'VERIFIED' : 'PENDING_VERIFICATION';
      const now = new Date();

      const purchases = [];
      for (const item of parsed.data.items) {
        const plan = snapshots.get(item.planId)!;
        for (let n = 0; n < item.quantity; n++) {
          const [p] = await tx
            .insert(purchaseSessions)
            .values({
              userId: ctx.auth!.user.id,
              planId: plan.planId,
              planSnapshot: plan,
              paymentReference: reference,
              expectedAmountKobo: plan.priceKobo,
              paymentInstructionSnapshot: payment,
              latestReceiptId: null,
              status: initialStatus,
              submittedAt: now,
              reviewedAt: isAlreadyVerified ? now : null,
              reviewedBy: null,
              verifiedPaymentReference: isAlreadyVerified ? nombaMatch.transactionId : null,
              verifiedPaymentDestinationId: isAlreadyVerified ? payment.destinationId : null,
              verifiedAmountKobo: isAlreadyVerified ? plan.priceKobo : null,
            })
            .returning();
          purchases.push(await purchaseDetail(tx, p!));
        }
      }

      await tx
        .update(users)
        .set({
          lastPurchaseAt: now,
          ...(isAlreadyVerified ? { lastVerifiedPurchaseAt: now } : {}),
        })
        .where(eq(users.id, ctx.auth!.user.id));

      if (isAlreadyVerified) {
        await tx
          .update(nombaIncomingPayments)
          .set({
            reconciledAt: now,
            reconciledPaymentReference: reference,
          })
          .where(eq(nombaIncomingPayments.transactionId, nombaMatch.transactionId));

        await emitAdminEvent(tx, 'PURCHASE_VERIFIED', {
          purchaseId: purchases[0]!.id,
          userId: ctx.auth!.user.id,
          paymentReference: reference,
          status: 'VERIFIED',
        });
        await emitCustomerEvent(tx, {
          userId: ctx.auth!.user.id,
          type: 'PURCHASE_VERIFIED',
          payload: {
            purchaseId: purchases[0]!.id,
            paymentReference: reference,
            status: 'VERIFIED',
            planTitle: purchases[0]!.plan.title,
          },
        });
      } else {
        await emitAdminEvent(tx, 'PURCHASE_SUBMITTED', {
          purchaseId: purchases[0]!.id,
          userId: ctx.auth!.user.id,
          paymentReference: reference,
          expectedAmountKobo: total,
          itemsCount: purchases.length,
        });

        // Trigger auto mock verification after 10s if enabled
        scheduleMockAutoVerification({
          orderReference: reference,
          amountKobo: total,
        });
      }

      return {
        paymentReference: reference,
        totalAmountKobo: total,
        paymentInstructions: payment,
        purchases,
      };
    },
  );
}

export async function uploadReceipt(ctx: Context) {
  const input = await fileInput(ctx);
  const storageKey = `receipts/${crypto.randomUUID()}`;
  await getDb()
    .insert(receiptObjects)
    .values({ storageKey, expiresAt: new Date(Date.now() + 3_600_000) });
  return keyed(
    ctx,
    'uploadPlanPurchaseReceipt',
    {
      id: ctx.params.id,
      checksum: input.checksum,
      type: input.type,
      filename: input.file.originalname,
    },
    201,
    async (tx) => {
      const [p] = await tx
        .select()
        .from(purchaseSessions)
        .where(eq(purchaseSessions.id, ctx.params.id));
      if (!p || p.userId !== ctx.auth!.user.id)
        throw new AppError('NOT_FOUND', 'Purchase not found.');
      await tx.select().from(users).where(eq(users.id, p.userId)).for('update');
      // Serialize uploads and reviews of any item in this order.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${p.userId + p.paymentReference}, 0))`,
      );
      const group = await tx
        .select()
        .from(purchaseSessions)
        .where(
          and(
            eq(purchaseSessions.userId, p.userId),
            eq(purchaseSessions.paymentReference, p.paymentReference),
          ),
        )
        .orderBy(purchaseSessions.id)
        .for('update');
      if (group.some((row) => !RECEIPT_OPEN_STATUSES.includes(row.status))) {
        throw new AppError('INVALID_STATE', 'Purchase is not accepting receipts.');
      }
      const current = group.find((row) => row.id === p.id)!;
      const rejected = current.status === 'REJECTED';
      if (rejected) {
        // Keep the rejection on the receipt it was about before the order is cleared for review.
        await recordReceiptReview(tx, current.reviewedReceiptId ?? current.latestReceiptId, {
          outcome: 'REJECTED',
          reason: current.reviewReason,
          by: current.reviewedBy,
          at: current.reviewedAt,
        });
      }
      const [previous] = current.latestReceiptId
        ? await tx
            .select()
            .from(purchaseReceipts)
            .where(eq(purchaseReceipts.id, current.latestReceiptId))
        : [];
      const [reservation] = await tx
        .select()
        .from(receiptObjects)
        .where(eq(receiptObjects.storageKey, storageKey))
        .for('update');
      if (!reservation || reservation.expiresAt <= new Date())
        throw new AppError('INVALID_STATE', 'Receipt upload reservation expired. Retry.');
      await receiptStorage.put(storageKey, input.file.buffer, input.type);
      const [receipt] = await tx
        .insert(purchaseReceipts)
        .values({
          purchaseSessionId: p.id,
          version: (previous?.version ?? 0) + 1,
          storageKey,
          originalFilename: input.file.originalname,
          detectedContentType: input.type,
          sizeBytes: input.file.size,
          checksum: input.checksum,
          uploadedBy: p.userId,
        })
        .returning();
      const updated = await tx
        .update(purchaseSessions)
        .set({
          latestReceiptId: receipt!.id,
          status: 'PENDING_VERIFICATION',
          submittedAt: current.submittedAt ?? new Date(),
          // A re-upload after rejection starts a fresh review of the whole order.
          ...(rejected
            ? { reviewedAt: null, reviewedBy: null, reviewedReceiptId: null, reviewReason: null }
            : {}),
        })
        .where(
          and(
            eq(purchaseSessions.userId, p.userId),
            eq(purchaseSessions.paymentReference, p.paymentReference),
          ),
        )
        .returning();
      if (!current.submittedAt)
        await tx.update(users).set({ lastPurchaseAt: new Date() }).where(eq(users.id, p.userId));
      await emitAdminEvent(tx, p.submittedAt ? 'RECEIPT_REPLACED' : 'PURCHASE_SUBMITTED', {
        purchaseId: p.id,
        userId: p.userId,
        paymentReference: p.paymentReference,
      });
      return purchaseDetail(
        tx,
        updated.find((row) => row.id === p.id)!,
      );
    },
  );
}

export async function reviewPurchase(ctx: Context, action: 'verify' | 'reject') {
  return keyed(
    ctx,
    action === 'verify' ? 'verifyPurchase' : 'rejectPurchase',
    { id: ctx.params.id, ...ctx.body },
    200,
    async (tx) => {
      const [p] = await tx
        .select()
        .from(purchaseSessions)
        .where(eq(purchaseSessions.id, ctx.params.id));
      if (!p) throw new AppError('NOT_FOUND', 'Purchase not found.');
      await tx.select().from(users).where(eq(users.id, p.userId)).for('update');
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${p.userId + p.paymentReference}, 0))`,
      );
      const group = await tx
        .select()
        .from(purchaseSessions)
        .where(
          and(
            eq(purchaseSessions.userId, p.userId),
            eq(purchaseSessions.paymentReference, p.paymentReference),
          ),
        )
        .orderBy(purchaseSessions.id)
        .for('update');
      if (group.some((row) => row.status !== 'PENDING_VERIFICATION'))
        throw new AppError('INVALID_STATE', 'Purchase is not pending verification.');
      const current = group.find((row) => row.id === p.id)!;
      if (ctx.body.reviewedReceiptId && current.latestReceiptId !== ctx.body.reviewedReceiptId) {
        throw new AppError('RECEIPT_CHANGED', 'Receipt changed since it was reviewed.');
      }
      const reference =
        action === 'verify'
          ? (ctx.body.verifiedPaymentReference ?? `MANUAL-${current.paymentReference}`)
          : null;
      const destination = current.paymentInstructionSnapshot.destinationId;
      if (action === 'verify' && ctx.body.verifiedPaymentReference) {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`payment:${destination}:${reference}`}, 0))`,
        );
        const used = await ordersPaidWith(tx, [destination], reference!);
        if (used.some((r) => r.userId !== p.userId || r.paymentReference !== p.paymentReference))
          throw new AppError(
            'PAYMENT_ALREADY_USED',
            'Bank payment already verified for another order.',
          );
      }
      const updated = await tx
        .update(purchaseSessions)
        .set({
          status: action === 'verify' ? 'VERIFIED' : 'REJECTED',
          reviewedAt: new Date(),
          reviewedBy: ctx.auth!.user.id,
          reviewedReceiptId: current.latestReceiptId,
          reviewReason: action === 'reject' ? (ctx.body.reason ?? 'Invalid receipt') : null,
          verifiedPaymentReference: reference,
          verifiedPaymentDestinationId: action === 'verify' ? destination : null,
          verifiedAmountKobo:
            action === 'verify' ? sql`${purchaseSessions.expectedAmountKobo}` : null,
        })
        .where(
          and(
            eq(purchaseSessions.userId, p.userId),
            eq(purchaseSessions.paymentReference, p.paymentReference),
          ),
        )
        .returning();
      const row = updated.find((r) => r.id === p.id)!;
      if (action === 'verify')
        await tx
          .update(users)
          .set({ lastVerifiedPurchaseAt: new Date() })
          .where(eq(users.id, row.userId));
      const status = action === 'verify' ? 'VERIFIED' : 'REJECTED';
      await emitAdminEvent(tx, action === 'verify' ? 'PURCHASE_VERIFIED' : 'PURCHASE_REJECTED', {
        purchaseId: row.id,
        userId: row.userId,
        paymentReference: row.paymentReference,
        status,
      });
      await emitCustomerEvent(tx, {
        userId: row.userId,
        type: action === 'verify' ? 'PURCHASE_VERIFIED' : 'PURCHASE_REJECTED',
        payload: {
          purchaseId: row.id,
          paymentReference: row.paymentReference,
          status,
          planTitle: row.planSnapshot.title,
          ...(action === 'reject' ? { reason: row.reviewReason } : {}),
        },
      });
      await recordReceiptReview(tx, current.latestReceiptId, {
        outcome: status,
        reason: row.reviewReason,
        by: ctx.auth!.user.id,
        at: row.reviewedAt,
      });
      await recordAdminAction(tx, {
        adminId: ctx.auth!.user.id,
        requestId: ctx.requestId,
        action: action === 'verify' ? 'PURCHASE_VERIFIED' : 'PURCHASE_REJECTED',
        targetType: 'purchase',
        targetId: row.id,
        reason: row.reviewReason,
        changes: { receiptId: current.latestReceiptId },
      });
      if (action === 'reject') {
        const [u] = await tx.select().from(users).where(eq(users.id, row.userId));
        // One email per rejected receipt: a re-uploaded receipt can be rejected again.
        await enqueue(
          tx,
          'PURCHASE_REJECTED',
          row.userId,
          u!.email,
          `purchase-rejected:${row.id}:${current.latestReceiptId}`,
          { reason: row.reviewReason },
        );
      }
      return adminPurchaseDetail(tx, row);
    },
  );
}

export async function adminPurchaseDetail(db: Executor, p: typeof purchaseSessions.$inferSelect) {
  const detail = await purchaseDetail(db, p);
  const [customer] = await db.select().from(users).where(eq(users.id, p.userId));
  const [reviewer] = p.reviewedBy
    ? await db.select().from(users).where(eq(users.id, p.reviewedBy))
    : [];
  const ref = (u: typeof users.$inferSelect) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
  });
  const receipts = [];
  for (const meta of detail.receipts) {
    const [receipt] = await db
      .select()
      .from(purchaseReceipts)
      .where(eq(purchaseReceipts.id, meta.id));
    const duplicates = await db
      .select({ purchaseId: purchaseSessions.id, receiptId: purchaseReceipts.id })
      .from(purchaseReceipts)
      .innerJoin(purchaseSessions, eq(purchaseReceipts.id, purchaseSessions.latestReceiptId))
      .where(
        and(
          eq(purchaseReceipts.checksum, receipt!.checksum),
          ne(purchaseReceipts.id, meta.id),
          or(
            ne(purchaseSessions.userId, p.userId),
            ne(purchaseSessions.paymentReference, p.paymentReference),
          ),
        ),
      );
    const [reviewer] = receipt!.reviewedBy
      ? await db.select().from(users).where(eq(users.id, receipt!.reviewedBy))
      : [];
    receipts.push({
      ...meta,
      checksum: receipt!.checksum,
      duplicateOf: duplicates,
      review: receipt!.reviewOutcome
        ? {
            outcome: receipt!.reviewOutcome,
            reason: receipt!.reviewReason,
            reviewedBy: reviewer ? ref(reviewer) : null,
            reviewedAt: receipt!.reviewedAt?.toISOString() ?? null,
          }
        : null,
    });
  }
  const [sale] = await db
    .select({ sale: deskSales, seller: users })
    .from(deskSales)
    .innerJoin(users, eq(users.id, deskSales.soldBy))
    .where(eq(deskSales.purchaseSessionId, p.id));
  return AdminPurchaseDetail.parse({
    ...detail,
    customer: ref(customer!),
    deskSale: sale
      ? {
          ...sale.sale,
          soldBy: ref(sale.seller),
          soldAt: sale.sale.createdAt.toISOString(),
        }
      : null,
    paymentReference: p.paymentReference,
    latestReceipt: receipts.find((r) => r.id === detail.latestReceipt?.id) ?? null,
    receipts,
    hasDuplicateReceipt: receipts.some((r) => r.duplicateOf.length > 0),
    review: {
      reviewedBy: reviewer ? ref(reviewer) : null,
      reviewedAt: p.reviewedAt?.toISOString() ?? null,
      reviewedReceiptId: p.reviewedReceiptId,
      reason: p.reviewReason,
      verifiedPaymentReference: p.verifiedPaymentReference,
      verifiedPaymentDestinationId: p.verifiedPaymentDestinationId,
      verifiedAmountKobo: p.verifiedAmountKobo,
    },
  });
}
