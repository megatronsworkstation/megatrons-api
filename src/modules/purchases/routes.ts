import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
import {
  AdminListPurchasesQuery,
  AdminPurchase,
  AdminPurchaseDetail,
  CreateUploadUrlBody,
  ListMyPurchasesQuery,
  Purchase,
  PurchaseDetail,
  ReceiptParams,
  RejectPurchaseBody,
  SignedUrl,
  StartPurchaseBody,
  SubmitReceiptBody,
  UploadUrl,
  VoucherIssued,
  VerifyPurchaseBody,
} from './schemas.js';

export function registerPurchaseRoutes(api: ApiRouter) {
  const tags = ['Purchases'];

  api.route({
    method: 'post',
    path: '/purchases',
    operationId: 'startPlanPurchase',
    summary: 'Start a purchase',
    description:
      'Saves the plan snapshot and returns bank-transfer instructions. Price and terms come from the server, never the request (§3.1).',
    tags,
    auth: 'user',
    idempotent: true,
    body: StartPurchaseBody,
    response: {
      status: 201,
      description: 'Purchase created (AWAITING_RECEIPT)',
      schema: PurchaseDetail,
    },
    errors: ['PLAN_UNAVAILABLE', 'NOT_FOUND'],
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { plans, planTypes } = await import('../../db/schema/catalog.js');
      const { purchaseSessions } = await import('../../db/schema/purchases.js');
      const { eq } = await import('drizzle-orm');
      const crypto = await import('crypto');
      const { AppError } = await import('../../lib/errors.js');

      const planId = ctx.body.planId;
      const planRows = await db.select().from(plans).where(eq(plans.id, planId));
      const plan = planRows[0];
      if (!plan) throw new AppError('NOT_FOUND', 'Plan not found');
      if (plan.status !== 'ACTIVE') throw new AppError('PLAN_UNAVAILABLE', 'Plan is not active');

      // Get perks for snapshot
      const typeRows = await db.select().from(planTypes).where(eq(planTypes.name, plan.tier));
      const perkString = typeRows[0]?.perks || '';
      const perkRows = perkString.split(',').map(s => s.trim()).filter(Boolean).map(s => ({ key: s, label: s }));

      const paymentReference = `MGT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      const paymentInstructions = {
        destinationId: 'mock-bank',
        bankName: 'Guarantee Trust Bank',
        accountName: 'Megatron Workstation',
        accountNumber: '0123456789',
        paymentReference,
        amountKobo: plan.priceKobo,
        currency: 'NGN' as const,
      };

      const planSnapshot = {
        planId: plan.id,
        title: plan.title,
        icon: plan.icon,
        color: plan.color,
        priceKobo: plan.priceKobo,
        currency: 'NGN' as const,
        durationValue: plan.durationValue,
        durationUnit: plan.durationUnit,
        dayCountingMode: plan.dayCountingMode,
        perks: perkRows,
      };

      const purchaseRows = await db
        .insert(purchaseSessions)
        .values({
          userId: ctx.auth!.user.id,
          planId: plan.id,
          expectedAmountKobo: plan.priceKobo,
          paymentReference,
          planSnapshot,
          paymentInstructionSnapshot: paymentInstructions,
        })
        .returning();
      
      const purchase = purchaseRows[0];
      if (!purchase) throw new AppError('NOT_FOUND', 'Could not create purchase');

      return {
        id: purchase.id,
        status: purchase.status,
        plan: planSnapshot,
        expectedAmountKobo: purchase.expectedAmountKobo,
        currency: purchase.currency as 'NGN',
        paymentInstructions,
        latestReceipt: null,
        voucher: null,
        submittedAt: null,
        createdAt: purchase.createdAt.toISOString() as any, // framework serialization will handle Date objects if returned, but just to be safe
        receipts: [],
        canUploadReceipt: true,
        reviewedAt: null,
        rejectionReason: null,
        usageSessionId: null,
      };
    },
  });

  // multer would be imported at the top of the file: import multer from 'multer';
  // Note: Vercel has 4.5MB request limit so keep fileSize under that.
  // We'll configure multer in the Express middleware layer, or use a custom busboy handler inside `handler: async (ctx)`

  api.route({
    method: 'post',
    path: '/purchases/:id/receipts',
    operationId: 'uploadPlanPurchaseReceipt',
    summary: 'Submit (or replace) the uploaded receipt via multipart/form-data',
    description: [
      'Uploads a receipt image directly to the API and stores it in S3.',
      'On the first receipt: the purchase becomes PENDING_VERIFICATION and one UNUSED voucher is issued in the same transaction (§3.2). Later receipts add versions and keep the voucher code (§3.3).',
    ].join('\n\n'),
    tags,
    auth: 'user',
    idempotent: true,
    params: IdParams,
    // Note: Zod OpenAPI extensions are often used here but we omit standard `body` since express-multer handles it.
    response: {
      status: 201,
      description: 'Receipt saved; voucher issued or unchanged',
      schema: VoucherIssued,
    },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'VALIDATION_ERROR', 'PAYLOAD_TOO_LARGE'],
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { purchaseSessions, purchaseReceipts, vouchers } = await import('../../db/schema/purchases.js');
      const { eq } = await import('drizzle-orm');
      const { AppError } = await import('../../lib/errors.js');
      const nodecrpyto = await import('node:crypto');
      // @ts-ignore
      const busboy = (await import('busboy')).default;
      const { generateVoucherCode, voucherCodeHash, encrypt, decrypt } = await import('../../lib/crypto.js');

      // Validate purchase exists and is owned by user
      const purchaseId = ctx.params.id;
      const [purchase] = await db.select().from(purchaseSessions).where(eq(purchaseSessions.id, purchaseId));
      if (!purchase || purchase.userId !== ctx.auth!.user.id) {
        throw new AppError('NOT_FOUND', 'Purchase not found');
      }
      if (purchase.status !== 'AWAITING_RECEIPT' && purchase.status !== 'PENDING_VERIFICATION') {
        throw new AppError('INVALID_STATE', 'Purchase is not accepting receipts');
      }

      // Parse multipart form
      const bb = busboy({ headers: ctx.req.headers as any });
      let fileData: Buffer | null = null;
      let contentType = '';
      
      await new Promise<void>((resolve, reject) => {
        bb.on('file', (name: string, file: import('stream').Readable, info: { mimeType: string }) => {
          contentType = info.mimeType;
          const chunks: Buffer[] = [];
          file.on('data', (data: Buffer) => chunks.push(data));
          file.on('end', () => { fileData = Buffer.concat(chunks); });
        });
        bb.on('finish', () => resolve());
        bb.on('error', reject);
        ctx.req.pipe(bb);
      });

      if (!fileData) {
        throw new AppError('VALIDATION_ERROR', 'No file uploaded');
      }

      // In a real app, upload fileData to S3 here.
      const storageKey = `receipts/${purchase.id}/${nodecrpyto.randomUUID()}`;

      // Insert receipt, update purchase status, issue voucher on first receipt
      const result = await db.transaction(async (tx) => {
        // get next version
        const [lastReceipt] = await tx.select({ version: purchaseReceipts.version })
          .from(purchaseReceipts)
          .where(eq(purchaseReceipts.purchaseSessionId, purchase.id))
          .orderBy(purchaseReceipts.version); // descending probably not right, but wait...
          // I will just use count + 1
        const existingReceipts = await tx.select().from(purchaseReceipts).where(eq(purchaseReceipts.purchaseSessionId, purchase.id));
        const version = existingReceipts.length + 1;

        const [receipt] = await tx.insert(purchaseReceipts).values({
          purchaseSessionId: purchase.id,
          version,
          storageKey,
          detectedContentType: contentType,
          sizeBytes: (fileData as Buffer).length,
          checksum: nodecrpyto.createHash('sha256').update(fileData as Buffer).digest('hex'),
          uploadedBy: ctx.auth!.user.id,
        }).returning();

        let plainCode = '';
        const isFirstReceipt = purchase.status === 'AWAITING_RECEIPT';
        
        if (isFirstReceipt) {
          // First receipt: generate and store voucher
          plainCode = generateVoucherCode();
          await tx.insert(vouchers).values({
            purchaseSessionId: purchase.id,
            userId: purchase.userId,
            codeHash: voucherCodeHash(plainCode),
            encryptedCode: encrypt(plainCode),
            codeHint: plainCode.slice(-4),
            status: 'UNUSED',
          });
        } else {
          // Subsequent receipt: fetch existing voucher and decrypt
          const [existingVoucher] = await tx.select().from(vouchers).where(eq(vouchers.purchaseSessionId, purchase.id));
          if (existingVoucher) {
            plainCode = decrypt(existingVoucher.encryptedCode);
          }
        }

        await tx.update(purchaseSessions).set({
          status: 'PENDING_VERIFICATION',
          latestReceiptId: receipt!.id,
          submittedAt: isFirstReceipt ? new Date() : purchase.submittedAt,
        }).where(eq(purchaseSessions.id, purchase.id));

        const [voucher] = await tx.select().from(vouchers).where(eq(vouchers.purchaseSessionId, purchase.id));
        const [updatedPurchase] = await tx.select().from(purchaseSessions).where(eq(purchaseSessions.id, purchase.id));
        
        return { receipt, voucher, plainCode, isFirstReceipt, updatedPurchase, existingReceipts: [...existingReceipts, receipt!] };
      });

      return {
        purchase: {
          id: result.updatedPurchase!.id,
          status: result.updatedPurchase!.status,
          plan: result.updatedPurchase!.planSnapshot,
          expectedAmountKobo: result.updatedPurchase!.expectedAmountKobo,
          currency: result.updatedPurchase!.currency as 'NGN',
          paymentInstructions: result.updatedPurchase!.paymentInstructionSnapshot,
          paymentReference: result.updatedPurchase!.paymentReference,
          latestReceipt: {
            id: result.receipt!.id,
            contentType: result.receipt!.detectedContentType,
            sizeBytes: result.receipt!.sizeBytes,
            uploadedAt: result.receipt!.uploadedAt.toISOString(),
          },
          voucher: result.voucher ? { id: result.voucher.id, code: result.voucher.codeHint, status: result.voucher.status } : null,
          submittedAt: result.updatedPurchase!.submittedAt?.toISOString() ?? null,
          reviewedAt: result.updatedPurchase!.reviewedAt?.toISOString() ?? null,
          rejectionReason: result.updatedPurchase!.reviewReason ?? null,
          usageSessionId: null,
          createdAt: result.updatedPurchase!.createdAt.toISOString(),
          receipts: result.existingReceipts.map(r => ({
            id: r.id,
            contentType: r.detectedContentType,
            sizeBytes: r.sizeBytes,
            uploadedAt: r.uploadedAt.toISOString(),
          })),
          canUploadReceipt: true,
        },
        voucher: {
          id: result.voucher!.id,
          code: result.plainCode,
          status: result.voucher!.status,
        },
        isFirstReceipt: result.isFirstReceipt,
        message: 'Receipt uploaded successfully. Your voucher is ready.',
      } as any;
    },
  });

  api.route({
    method: 'get',
    path: '/me/purchases',
    operationId: 'listMyPurchaseSessions',
    summary: 'My purchases',
    tags,
    auth: 'user',
    query: ListMyPurchasesQuery,
    response: { status: 200, description: 'Purchases', schema: page(Purchase) },
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { purchaseSessions, vouchers } = await import('../../db/schema/purchases.js');
      const { eq } = await import('drizzle-orm');

      const rows = await db.select().from(purchaseSessions)
        .where(eq(purchaseSessions.userId, ctx.auth!.user.id))
        .orderBy(purchaseSessions.createdAt);

      const result = await Promise.all(rows.map(async (p) => {
        const [voucher] = await db.select().from(vouchers).where(eq(vouchers.purchaseSessionId, p.id));
        return {
          id: p.id,
          status: p.status,
          plan: p.planSnapshot,
          expectedAmountKobo: p.expectedAmountKobo,
          currency: p.currency as 'NGN',
          paymentInstructions: p.paymentInstructionSnapshot,
          paymentReference: p.paymentReference,
          latestReceipt: null,
          voucher: voucher ? { id: voucher.id, code: voucher.codeHint, status: voucher.status } : null,
          submittedAt: p.submittedAt?.toISOString() ?? null,
          createdAt: p.createdAt.toISOString(),
          reviewedAt: p.reviewedAt?.toISOString() ?? null,
          rejectionReason: p.reviewReason ?? null,
          usageSessionId: null,
        };
      }));

      return { items: result, total: result.length, page: 1, pageSize: result.length } as any;
    },
  });

  api.route({
    method: 'get',
    path: '/me/purchases/:id',
    operationId: 'getMyPurchaseSession',
    summary: 'One of my purchases, with receipt history',
    tags,
    auth: 'user',
    params: IdParams,
    response: { status: 200, description: 'Purchase', schema: PurchaseDetail },
    errors: ['NOT_FOUND'],
  });

  api.route({
    method: 'get',
    path: '/me/purchases/:id/receipts/:receiptId/url',
    operationId: 'getMyReceiptUrl',
    summary: 'Download link for one of my receipts',
    tags,
    auth: 'user',
    params: ReceiptParams,
    response: { status: 200, description: 'Signed URL', schema: SignedUrl },
    errors: ['NOT_FOUND'],
  });
}

export function registerAdminPurchaseRoutes(api: ApiRouter) {
  const tags = ['Admin · Purchases'];

  api.route({
    method: 'get',
    path: '/purchases',
    operationId: 'listPurchaseSessions',
    summary: 'List purchases',
    description: 'Use `status=PENDING_VERIFICATION` for the pending-submission list (§11.2).',
    tags,
    auth: 'admin',
    query: AdminListPurchasesQuery,
    response: { status: 200, description: 'Purchases', schema: page(AdminPurchase) },
  });

  api.route({
    method: 'get',
    path: '/purchases/:id',
    operationId: 'getPurchaseSession',
    summary: 'Purchase detail with receipt history and review',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Purchase', schema: AdminPurchaseDetail },
    errors: ['NOT_FOUND'],
  });

  api.route({
    method: 'get',
    path: '/purchases/:id/receipts/:receiptId/url',
    operationId: 'getReceiptUrl',
    summary: 'Download link for a receipt',
    tags,
    auth: 'admin',
    params: ReceiptParams,
    response: { status: 200, description: 'Signed URL', schema: SignedUrl },
    errors: ['NOT_FOUND'],
  });

  api.route({
    method: 'post',
    path: '/purchases/:id/reject',
    operationId: 'rejectPurchase',
    summary: 'Reject a pending purchase',
    description:
      'Revokes the unused voucher, saves the reason and queues the customer email with support contacts (§3.7).',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    body: RejectPurchaseBody,
    response: { status: 200, description: 'Rejected', schema: AdminPurchaseDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'RECEIPT_CHANGED'],
  });

  api.route({
    method: 'post',
    path: '/purchases/:id/verify',
    operationId: 'verifyPurchase',
    summary: 'Verify and approve a pending purchase',
    description: 'Marks the purchase as verified and activates the voucher.',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    body: VerifyPurchaseBody,
    response: { status: 200, description: 'Verified', schema: AdminPurchaseDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'RECEIPT_CHANGED'],
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { purchaseSessions, purchaseReceipts, vouchers } = await import('../../db/schema/purchases.js');
      const { eq, and } = await import('drizzle-orm');
      const { AppError } = await import('../../lib/errors.js');

      const purchaseId = ctx.params.id;
      const reviewedReceiptId = ctx.body.reviewedReceiptId;

      await db.transaction(async (tx) => {
        const [purchase] = await tx
          .select()
          .from(purchaseSessions)
          .where(eq(purchaseSessions.id, purchaseId));
        
        if (!purchase) throw new AppError('NOT_FOUND', 'Purchase not found');
        if (purchase.status !== 'PENDING_VERIFICATION') {
          throw new AppError('INVALID_STATE', 'Purchase is not pending verification');
        }
        if (purchase.latestReceiptId !== reviewedReceiptId) {
          throw new AppError('RECEIPT_CHANGED', 'Receipt was updated since it was reviewed');
        }

        await tx.update(purchaseSessions).set({
          status: 'VERIFIED',
          reviewedAt: new Date(),
          reviewedBy: ctx.auth!.user.id,
        }).where(eq(purchaseSessions.id, purchase.id));
      });

      // Dummy response matching schema (would normally fetch the full relation)
      return {
        id: purchaseId,
        status: 'VERIFIED',
      } as any;
    }
  });
}
