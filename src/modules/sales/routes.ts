import type { ApiRouter } from '../../http/route.js';
import { createDeskSale } from './desk-sales.js';
import { DeskSaleBody, DeskSaleResult } from './schemas.js';

export function registerAdminSalesRoutes(api: ApiRouter) {
  api.route({
    method: 'post',
    path: '/sales',
    operationId: 'createDeskSale',
    summary: 'Record a walk-in sale (cash, transfer or POS)',
    description: [
      'Creates a verified purchase for the customer and records how it was paid and which staff member sold it.',
      'With `checkIn: true` the pass starts and today’s visit is recorded in the same transaction; if check-in is refused (closed, active pass, shortened time not acknowledged) nothing is sold.',
      'A transfer or POS reference can pay for one order only.',
    ].join('\n\n'),
    tags: ['Admin · Sales'],
    auth: 'admin',
    idempotent: true,
    body: DeskSaleBody,
    response: { status: 201, description: 'Sold', schema: DeskSaleResult },
    errors: [
      'NOT_FOUND',
      'ACCOUNT_INACTIVE',
      'PLAN_UNAVAILABLE',
      'PAYMENT_AMOUNT_MISMATCH',
      'PAYMENT_ALREADY_USED',
      'USER_HAS_ACTIVE_SESSION',
      'OUTSIDE_OPENING_HOURS',
      'INSUFFICIENT_TIME_BEFORE_CLOSING',
    ],
    handler: async (ctx) => DeskSaleResult.parse(await createDeskSale(ctx)),
  });
}
