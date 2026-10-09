import { z } from 'zod';
import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
import { getAdminPurchase, getMyPurchase, getReceiptDownload, listMyPurchases } from './read.js';
import { listAdminPurchases } from './admin-list.js';
import { rejectPurchase, verifyPurchase } from './review.js';
import { startPurchase, submitReceipt } from './service.js';
import { MULTIPART_MAX_BYTES, parseReceipt } from './upload.js';
import {
  AdminListPurchasesQuery, AdminPurchase, AdminPurchaseDetail, ListMyPurchasesQuery,
  Purchase, PurchaseDetail, ReceiptParams, RejectPurchaseBody, SignedUrl, StartPurchaseBody,
  VoucherIssued, VerifyPurchaseBody,
} from './schemas.js';

export function registerPurchaseRoutes(api: ApiRouter) {
  const tags = ['Purchases'];
  api.route({
    method: 'post', path: '/purchases', operationId: 'startPlanPurchase', summary: 'Start a purchase',
    description: 'Freezes server-owned plan terms, type perks and receiving account from configuration. Same-key retries replay the original purchase.',
    tags, auth: 'user', idempotent: true, body: StartPurchaseBody,
    response: { status: 201, description: 'Purchase created (AWAITING_RECEIPT)', schema: PurchaseDetail },
    errors: ['PLAN_UNAVAILABLE', 'NOT_FOUND'],
    handler: async ({ body, auth, idempotencyKey }) =>
      startPurchase(getDb(), auth!.user.id, body.planId, idempotencyKey!),
  });

  api.route({
    method: 'post', path: '/purchases/:id/receipts', operationId: 'uploadPlanPurchaseReceipt',
    summary: 'Submit or replace a receipt using multipart/form-data',
    description: `Upload exactly one file field (JPEG, PNG or PDF), at most ${MULTIPART_MAX_BYTES} bytes. The first receipt issues an unused voucher and queues a notification; later versions preserve its code. A voucher alone does not confirm payment.`,
    tags, auth: 'user', idempotent: true, params: IdParams,
    externalBody: {
      contentType: 'multipart/form-data',
      schema: z.object({ file: z.string().meta({ format: 'binary', description: `Receipt; maximum ${MULTIPART_MAX_BYTES} bytes` }) }),
    },
    response: { status: 201, description: 'Receipt saved; voucher issued or unchanged', schema: VoucherIssued },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'VALIDATION_ERROR', 'PAYLOAD_TOO_LARGE', 'STORAGE_UNAVAILABLE'],
    handler: async ({ params, auth, idempotencyKey, req, res }) => {
      res.set('Cache-Control', 'no-store');
      const file = await parseReceipt(req, res);
      return submitReceipt(getDb(), auth!.user.id, params.id, idempotencyKey!, file);
    },
  });

  api.route({
    method: 'get', path: '/me/purchases', operationId: 'listMyPurchaseSessions', summary: 'My purchases',
    tags, auth: 'user', query: ListMyPurchasesQuery,
    response: { status: 200, description: 'Purchases', schema: page(Purchase) },
    handler: async ({ auth, query }) => listMyPurchases(getDb(), auth!.user.id, query),
  });

  api.route({
    method: 'get', path: '/me/purchases/:id', operationId: 'getMyPurchaseSession',
    summary: 'One of my purchases, with receipt history', tags, auth: 'user', params: IdParams,
    response: { status: 200, description: 'Purchase', schema: PurchaseDetail }, errors: ['NOT_FOUND'],
    handler: async ({ auth, params }) => getMyPurchase(getDb(), auth!.user.id, params.id),
  });

  api.route({
    method: 'get', path: '/me/purchases/:id/receipts/:receiptId/url', operationId: 'getMyReceiptUrl',
    summary: 'Download link for one of my receipts', tags, auth: 'user', params: ReceiptParams,
    response: { status: 200, description: 'Signed URL', schema: SignedUrl },
    errors: ['NOT_FOUND', 'STORAGE_UNAVAILABLE'],
    handler: async ({ auth, params, res }) => {
      res.set('Cache-Control', 'no-store');
      return getReceiptDownload(getDb(), params.id, params.receiptId, auth!.user.id);
    },
  });
}

export function registerAdminPurchaseRoutes(api: ApiRouter) {
  const tags = ['Admin · Purchases'];
  api.route({
    method: 'get', path: '/purchases', operationId: 'listPurchaseSessions', summary: 'List purchases',
    description: 'Use status=PENDING_VERIFICATION for the pending-submission list.',
    tags, auth: 'admin', query: AdminListPurchasesQuery,
    response: { status: 200, description: 'Purchases', schema: page(AdminPurchase) },
    handler: async ({ auth, query, res }) => {
      res.set('Cache-Control', 'no-store');
      return listAdminPurchases(getDb(), auth!.user.id, query);
    },
  });

  api.route({
    method: 'get', path: '/purchases/:id', operationId: 'getPurchaseSession',
    summary: 'Purchase detail with receipt history and review', tags, auth: 'admin', params: IdParams,
    response: { status: 200, description: 'Purchase', schema: AdminPurchaseDetail }, errors: ['NOT_FOUND'],
    handler: async ({ params }) => getAdminPurchase(getDb(), params.id),
  });

  api.route({
    method: 'get', path: '/purchases/:id/receipts/:receiptId/url', operationId: 'getReceiptUrl',
    summary: 'Download link for a receipt', tags, auth: 'admin', params: ReceiptParams,
    response: { status: 200, description: 'Signed URL', schema: SignedUrl },
    errors: ['NOT_FOUND', 'STORAGE_UNAVAILABLE'],
    handler: async ({ params, res }) => {
      res.set('Cache-Control', 'no-store');
      return getReceiptDownload(getDb(), params.id, params.receiptId);
    },
  });

  api.route({
    method: 'post', path: '/purchases/:id/reject', operationId: 'rejectPurchase', summary: 'Reject a pending purchase',
    description: 'Checks the reviewed receipt version, revokes the unused voucher, saves the reason and queues the notification together.',
    tags, auth: 'admin', idempotent: true, params: IdParams, body: RejectPurchaseBody,
    response: { status: 200, description: 'Rejected', schema: AdminPurchaseDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'RECEIPT_CHANGED'],
    handler: async ({ auth, params, body, idempotencyKey, requestId }) =>
      rejectPurchase(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!, body),
  });

  api.route({
    method: 'post', path: '/purchases/:id/verify', operationId: 'verifyPurchase', summary: 'Verify a pending purchase',
    description: 'Records the bank-confirmed amount, receiving account and incoming transfer reference. Checks the latest receipt and prevents transfer reuse. Check-in is a separate action.',
    tags, auth: 'admin', idempotent: true, params: IdParams, body: VerifyPurchaseBody,
    response: { status: 200, description: 'Verified', schema: AdminPurchaseDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'RECEIPT_CHANGED', 'PAYMENT_AMOUNT_MISMATCH', 'PAYMENT_ALREADY_USED'],
    handler: async ({ auth, params, body, idempotencyKey, requestId }) =>
      verifyPurchase(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!, body),
  });
}
