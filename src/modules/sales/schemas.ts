import { z } from 'zod';
import { DESK_PAYMENT_METHODS } from '../../db/schema/enums.js';
import { Id, Kobo } from '../../http/schemas.js';
import { AdminPurchaseDetail, DeskSale } from '../purchases/schemas.js';
import { AdminSession, CheckIn } from '../sessions/schemas.js';

export const DeskPaymentMethod = z.enum(DESK_PAYMENT_METHODS).meta({ id: 'DeskPaymentMethod' });

export const DeskSaleBody = z
  .object({
    userId: Id,
    planId: Id,
    paymentMethod: DeskPaymentMethod,
    amountReceivedKobo: Kobo.meta({
      description:
        'Cash may exceed the price (the change is recorded); TRANSFER and POS must equal it',
    }),
    transactionReference: z
      .string()
      .trim()
      .min(4)
      .max(100)
      .optional()
      .meta({
        description:
          'Bank or POS transaction reference. Required for TRANSFER and POS; ignored for CASH.',
      }),
    checkIn: z
      .boolean()
      .default(false)
      .meta({ description: "Start the pass and record today's visit in the same step" }),
    acknowledgedShortenedMinutes: z.int().nonnegative().optional().meta({
      description:
        'With checkIn on an hourly pass near closing: the shortened minutes shown to the customer',
    }),
  })
  .superRefine((b, ctx) => {
    if (b.paymentMethod !== 'CASH' && !b.transactionReference)
      ctx.addIssue({
        code: 'custom',
        path: ['transactionReference'],
        message: 'Required for TRANSFER and POS',
      });
  })
  .meta({ id: 'DeskSaleBody' });

export const DeskSaleResult = z
  .object({
    sale: DeskSale,
    purchase: AdminPurchaseDetail,
    session: AdminSession.nullable().meta({ description: 'Set when checkIn was true' }),
    checkIn: CheckIn.nullable(),
  })
  .meta({ id: 'DeskSaleResult' });
