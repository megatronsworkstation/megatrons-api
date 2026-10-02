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
  });

  api.route({
    method: 'post',
    path: '/purchases/:id/receipts/upload-url',
    operationId: 'createReceiptUploadUrl',
    summary: 'Get a presigned URL to upload a receipt file',
    description:
      'Step 1 of 2. PUT the file to `uploadUrl` with the returned headers, then call `uploadPlanPurchaseReceipt`. JPEG, PNG or PDF up to 10 MB. Uploads go straight to storage because Vercel caps request bodies at 4.5 MB.',
    tags,
    auth: 'user',
    params: IdParams,
    body: CreateUploadUrlBody,
    response: { status: 201, description: 'Upload URL', schema: UploadUrl },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'RATE_LIMITED'],
  });

  api.route({
    method: 'post',
    path: '/purchases/:id/receipts',
    operationId: 'uploadPlanPurchaseReceipt',
    summary: 'Submit (or replace) the uploaded receipt',
    description: [
      'Step 2 of 2. The server checks the stored file (size, real content type, checksum) and saves a new receipt version.',
      'On the first receipt: the purchase becomes PENDING_VERIFICATION and one UNUSED voucher is issued in the same transaction (§3.2). Later receipts add versions and keep the voucher code (§3.3).',
    ].join('\n\n'),
    tags,
    auth: 'user',
    idempotent: true,
    params: IdParams,
    body: SubmitReceiptBody,
    response: {
      status: 201,
      description: 'Receipt saved; voucher issued or unchanged',
      schema: VoucherIssued,
    },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'VALIDATION_ERROR', 'PAYLOAD_TOO_LARGE'],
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
}
