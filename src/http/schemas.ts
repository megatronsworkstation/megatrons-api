import { z } from 'zod';
import { config } from '../config/index.js';
import {
  DAY_COUNTING_MODES,
  DURATION_UNITS,
  PERK_STATUSES,
  PLAN_STATUSES,
  PURCHASE_STATUSES,
  USAGE_SESSION_STATUSES,
  USER_STATUSES,
  USER_TYPES,
  VOUCHER_STATUSES,
} from '../db/schema/enums.js';
import { ERROR_CODES } from '../lib/errors.js';

/** Building blocks shared by every module's request/response schemas. */

export const Id = z
  .uuid()
  .meta({ description: 'Opaque identifier', example: '0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f80' });
export const Timestamp = z.iso.datetime({ offset: true }).meta({
  description: 'ISO 8601 timestamp (UTC)',
  example: '2026-10-02T09:15:00.000Z',
});
export const BusinessDate = z.iso.date().meta({
  description: 'WAT (UTC+1) business date, YYYY-MM-DD',
  example: '2026-10-02',
});
export const Kobo = z
  .int()
  .positive()
  .meta({ description: 'Amount in kobo (NGN × 100)', example: 500000 });
export const Currency = z.literal('NGN');
export const Email = z.email().max(254);
export const Reason = z
  .string()
  .trim()
  .min(3)
  .max(500)
  .meta({ description: 'Required reason, kept in the audit log' });

export const UserRole = z.enum(USER_TYPES).meta({ id: 'UserRole' });
export const UserStatus = z.enum(USER_STATUSES).meta({ id: 'UserStatus' });
export const PlanStatus = z.enum(PLAN_STATUSES).meta({ id: 'PlanStatus' });
export const PerkStatus = z.enum(PERK_STATUSES).meta({ id: 'PerkStatus' });
export const DurationUnit = z.enum(DURATION_UNITS).meta({ id: 'DurationUnit' });
export const DayCountingMode = z.enum(DAY_COUNTING_MODES).meta({ id: 'DayCountingMode' });
export const PurchaseStatus = z.enum(PURCHASE_STATUSES).meta({ id: 'PurchaseStatus' });
export const VoucherStatus = z.enum(VOUCHER_STATUSES).meta({ id: 'VoucherStatus' });
export const SessionStatus = z.enum(USAGE_SESSION_STATUSES).meta({ id: 'SessionStatus' });

export const ErrorBody = z
  .object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
    details: z.record(z.string(), z.unknown()).optional(),
    requestId: z.string(),
  })
  .meta({ id: 'Error', description: 'Error body (§13)' });

/** `?limit=&cursor=` (§7). */
export const PageQuery = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(config.pagination.maxLimit)
    .default(config.pagination.defaultLimit),
  cursor: z
    .string()
    .max(500)
    .optional()
    .meta({ description: 'Opaque cursor from a previous page' }),
  order: z.enum(['asc', 'desc']).default('desc'),
});

export const page = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    nextCursor: z
      .string()
      .nullable()
      .meta({ description: 'Pass as `cursor` for the next page; null on the last page' }),
  });

/** Inclusive WAT date range filter → `<name>From`, `<name>To`. */
export const dateRange = <N extends string>(name: N) =>
  z.object({
    [`${name}From`]: BusinessDate.optional(),
    [`${name}To`]: BusinessDate.optional(),
  } as Record<`${N}From` | `${N}To`, z.ZodOptional<typeof BusinessDate>>);

export const IdParams = z.object({ id: Id });

/** Bodies with only a reason (suspend, revoke, terminate…). */
export const ReasonBody = z.object({ reason: Reason });

export const Accepted = z.object({ accepted: z.literal(true) }).meta({ id: 'Accepted' });

/** Plan terms frozen at purchase creation (§2.1). */
export const PlanSnapshotSchema = z
  .object({
    planId: Id,
    title: z.string(),
    icon: z.string(),
    color: z.string(),
    priceKobo: Kobo,
    currency: Currency,
    durationValue: z.int().positive(),
    durationUnit: DurationUnit,
    dayCountingMode: DayCountingMode.nullable(),
    perks: z.array(z.object({ key: z.string(), label: z.string() })),
  })
  .meta({ id: 'PlanSnapshot' });

export const PaymentInstructions = z
  .object({
    destinationId: z.string(),
    bankName: z.string(),
    accountName: z.string(),
    accountNumber: z.string(),
    paymentReference: z.string().meta({ description: 'Put this in the transfer narration' }),
    amountKobo: Kobo,
    currency: Currency,
  })
  .meta({ id: 'PaymentInstructions' });

export const UserRef = z
  .object({ id: Id, name: z.string().nullable(), email: z.string(), phone: z.string().nullable() })
  .meta({ id: 'UserRef' });
