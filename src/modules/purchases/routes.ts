import { getPurchase, receiptDownload, listMyPurchases } from './read.js';
import { listOrders } from './list.js';
import { startPurchase, checkoutPurchases, uploadReceipt, reviewPurchase } from './writes.js';
import { getReceiptData } from './receipt.js';
import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
import {
  AdminListPurchasesQuery,
  AdminPurchase,
  AdminPurchaseDetail,
  ReceiptData,
  CheckoutBody,
  CheckoutForm,
  CheckoutResult,
  ListMyPurchasesQuery,
  Purchase,
  PurchaseDetail,
  ReceiptForm,
  ReceiptParams,
  RejectPurchaseBody,
  SignedUrl,
  StartPurchaseBody,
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
    handler: startPurchase,
  });

  api.route({
    method: 'post',
    path: '/purchases/checkout',
    operationId: 'checkoutPlanPurchases',
    summary: 'Checkout multiple plan purchases in one atomic action',
    description:
      'Atomically creates purchase sessions with status PENDING_VERIFICATION and stores the receipt and its metadata. The receipt is stored privately before the order commits.',
    tags,
    auth: 'user',
    idempotent: true,
    body: CheckoutBody,
    response: {
      status: 201,
      description: 'Checkout order created with receipt (PENDING_VERIFICATION)',
      schema: CheckoutResult,
    },
    errors: [
      'PLAN_UNAVAILABLE',
      'NOT_FOUND',
      'VALIDATION_ERROR',
      'PAYLOAD_TOO_LARGE',
      'INVALID_STATE',
    ],
    handler: checkoutPurchases,
  });

  api.route({
    method: 'post',
    path: '/purchases/:id/receipts',
    operationId: 'uploadPlanPurchaseReceipt',
    summary: 'Submit (or replace) the uploaded receipt via multipart/form-data',
    description: [
      'Uploads a receipt image directly to the API.',
      'The first receipt moves the order to PENDING_VERIFICATION. Later receipts add versions across the order.',
      'A REJECTED order takes a new receipt too: the whole order goes back to PENDING_VERIFICATION and the rejection reason is cleared, while the rejection stays on the earlier receipt version (admin `receipts[].review`). VERIFIED and CANCELLED orders are locked.',
    ].join('\n\n'),
    tags,
    auth: 'user',
    idempotent: true,
    params: IdParams,
    multipartBody: ReceiptForm,
    response: {
      status: 201,
      description: 'Receipt stored',
      schema: PurchaseDetail,
    },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'VALIDATION_ERROR', 'PAYLOAD_TOO_LARGE'],
    handler: uploadReceipt,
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
    handler: async ({ auth, query }) => listMyPurchases(auth!.user.id, query),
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
    handler: async ({ params, auth }) =>
      PurchaseDetail.parse(await getPurchase(params.id, auth!.user.id)),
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
    handler: async ({ params, auth, res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return receiptDownload(params.id, params.receiptId, auth!.user.id);
    },
  });

  api.route({
    method: 'get',
    path: '/me/purchases/:id/receipt',
    operationId: 'getMyReceiptData',
    summary: 'Receipt data for generating receipt image',
    tags,
    auth: 'user',
    params: IdParams,
    response: { status: 200, description: 'Receipt data', schema: ReceiptData },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
    handler: async ({ params, auth }) => getReceiptData(params.id, auth!.user.id),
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
    handler: async ({ query }) => listOrders(query),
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
    handler: async ({ params }) => AdminPurchaseDetail.parse(await getPurchase(params.id)),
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
    handler: async ({ params, res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return receiptDownload(params.id, params.receiptId);
    },
  });

  api.route({
    method: 'post',
    path: '/purchases/:id/reject',
    operationId: 'rejectPurchase',
    summary: 'Reject a pending purchase',
    description:
      'Rejects all pending items in the payment order and saves the customer-facing reason.',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    body: RejectPurchaseBody,
    response: { status: 200, description: 'Rejected', schema: AdminPurchaseDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'RECEIPT_CHANGED', 'PAYMENT_ALREADY_USED'],
    handler: (ctx) => reviewPurchase(ctx, 'reject'),
  });

  api.route({
    method: 'post',
    path: '/purchases/:id/verify',
    operationId: 'verifyPurchase',
    summary: 'Verify and approve a pending purchase',
    description: 'Marks every item in the payment order as verified.',
    tags,
    auth: 'admin',
    idempotent: true,
    params: IdParams,
    body: VerifyPurchaseBody,
    response: { status: 200, description: 'Verified', schema: AdminPurchaseDetail },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'RECEIPT_CHANGED', 'PAYMENT_ALREADY_USED'],
    handler: (ctx) => reviewPurchase(ctx, 'verify'),
  });

  api.route({
    method: 'get',
    path: '/purchases/:id/receipt',
    operationId: 'getAdminReceiptData',
    summary: 'Receipt data for generating receipt image',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Receipt data', schema: ReceiptData },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
    handler: async ({ params }) => getReceiptData(params.id),
  });
}
