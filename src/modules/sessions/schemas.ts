import { z } from 'zod';
import { validateDateRanges } from '../../lib/list-filters.js';
import {
  BusinessDate,
  ErrorBody,
  Id,
  Kobo,
  PageQuery,
  PlanSnapshotSchema,
  Reason,
  SessionStatus,
  Timestamp,
  UserRef,
} from '../../http/schemas.js';
import { AdminPurchaseDetail, AdminReceiptMeta, VerifyPurchaseBody, VoucherSummary } from '../purchases/schemas.js';

export const SessionKind = z
  .enum(['HOURLY', 'SINGLE_DAY', 'ATTENDANCE_DAYS', 'CONSECUTIVE_DAYS'])
  .meta({ id: 'SessionKind' });

export const CheckIn = z
  .object({
    id: Id,
    usageSessionId: Id,
    businessDate: BusinessDate,
    checkedInAt: Timestamp,
    accessEndsAt: Timestamp,
    closingAt: Timestamp,
  })
  .meta({ id: 'CheckIn' });

export const SessionProgress = z
  .object({
    kind: SessionKind,
    /** ATTENDANCE_DAYS */
    daysUsed: z.int().nullable(),
    daysTotal: z.int().nullable(),
    daysRemaining: z.int().nullable(),
    /** HOURLY and current attendance date */
    remainingSeconds: z
      .int()
      .nullable()
      .meta({ description: 'Until the current access deadline; animate locally' }),
    attendingToday: z.boolean(),
    displayText: z.string().meta({ example: "You're using day 3 of 7." }),
  })
  .meta({ id: 'SessionProgress' });

export const UsageSession = z
  .object({
    id: Id,
    status: SessionStatus,
    effectiveStatus: SessionStatus.meta({
      description:
        'Computed from deadlines at serverNow; may be EXPIRED before the stored status updates (§3.5)',
    }),
    plan: PlanSnapshotSchema,
    voucherId: Id,
    purchaseId: Id,
    startedAt: Timestamp,
    startBusinessDate: BusinessDate,
    expiresAt: Timestamp.nullable().meta({
      description: 'Null for attendance-day plans until the final day starts',
    }),
    currentAccessEndsAt: Timestamp.nullable(),
    shortenedFromMinutes: z.int().nullable(),
    terminatedAt: Timestamp.nullable(),
    terminationReason: z.string().nullable(),
    progress: SessionProgress,
  })
  .meta({ id: 'UsageSession' });

export const ActiveSessionResponse = z
  .object({
    serverNow: Timestamp,
    session: UsageSession.nullable(),
    todayCheckIn: CheckIn.nullable(),
    unusedVoucherCount: z
      .int()
      .meta({ description: 'For the "another voucher can activate after this session ends" note' }),
  })
  .meta({ id: 'ActiveSessionResponse' });

export const ListMySessionsQuery = PageQuery.extend({
  status: z.enum(['EXPIRED', 'TERMINATED']).optional(),
  startedFrom: BusinessDate.optional(),
  startedTo: BusinessDate.optional(),
}).refine((query) => !query.startedFrom || !query.startedTo || query.startedFrom <= query.startedTo, {
  path: ['startedTo'], message: 'Must be on or after startedFrom',
});

// ---- Admin ----

export const AdminSession = UsageSession.extend({ customer: UserRef }).meta({ id: 'AdminSession' });

export const AdminSessionDetail = AdminSession.extend({
  checkIns: z.array(CheckIn),
  purchase: z.object({
    id: Id,
    paymentReference: z.string(),
    verifiedPaymentReference: z.string().nullable(),
    verifiedAmountKobo: Kobo.nullable(),
    reviewedBy: UserRef.nullable(),
    reviewedAt: Timestamp.nullable(),
  }),
  voucher: VoucherSummary,
  terminatedBy: UserRef.nullable(),
}).meta({ id: 'AdminSessionDetail' });

export const AdminListActiveSessionsQuery = PageQuery.extend({
  userId: Id.optional(),
  planId: Id.optional(),
  search: z.string().trim().max(100).refine((value) => !value.includes('\0')).optional()
    .meta({ description: 'Customer name/email/phone or the saved plan title' }),
});

export const AdminListPastSessionsQuery = AdminListActiveSessionsQuery.extend({
  status: z.enum(['EXPIRED', 'TERMINATED']).optional(),
  startedFrom: BusinessDate.optional(),
  startedTo: BusinessDate.optional(),
}).superRefine(validateDateRanges(['startedFrom', 'startedTo']));

export const TodayCheckInsQuery = PageQuery.extend({
  userId: Id.optional(),
  planId: Id.optional(),
  date: BusinessDate.optional().meta({ description: 'Defaults to today (WAT)' }),
});

export const TodayCheckIn = CheckIn.extend({
  customer: UserRef,
  plan: PlanSnapshotSchema,
  sessionStatus: SessionStatus,
  checkedInBy: UserRef,
}).meta({ id: 'TodayCheckIn' });

export const CheckInExistingResult = z
  .object({
    created: z.boolean().meta({ description: "False when today's record already existed" }),
    checkIn: CheckIn,
    session: AdminSession,
  })
  .meta({ id: 'CheckInResult' });

export const TerminateSessionBody = z.object({ reason: Reason.refine((value) => !value.includes('\0')) });

// ---- First check-in (§3.4, §9.4) ----

export const CheckInLookupParams = z.object({
  voucherIdOrCode: z.string().trim().min(4).max(64),
});

export const ProposedAccess = z
  .object({
    kind: SessionKind,
    startsAt: Timestamp,
    closesAt: Timestamp,
    expiresAt: Timestamp.nullable().meta({
      description: 'Null for attendance-day plans (no deadline between visits)',
    }),
    requestedMinutes: z.int().nullable(),
    grantedMinutes: z.int().nullable(),
    shortened: z
      .boolean()
      .meta({ description: 'Admin must send acknowledgedShortenedMinutes = grantedMinutes' }),
    daysTotal: z.int().nullable(),
  })
  .meta({ id: 'ProposedAccess' });

export const CheckInDetails = z
  .object({
    serverNow: Timestamp,
    customer: UserRef.extend({ status: z.string() }),
    voucher: VoucherSummary,
    purchase: AdminPurchaseDetail.pick({
      id: true,
      status: true,
      plan: true,
      expectedAmountKobo: true,
      paymentReference: true,
      paymentInstructions: true,
      submittedAt: true,
      review: true,
    }),
    latestReceipt: AdminReceiptMeta.nullable(),
    activeSession: AdminSession.nullable(),
    proposedAccess: ProposedAccess.nullable(),
    eligibility: z.object({
      canActivate: z.boolean(),
      blockers: z.array(ErrorBody.pick({ code: true, message: true })),
    }),
    paymentDestinations: z.array(
      z.object({
        id: z.string(),
        bankName: z.string(),
        accountName: z.string(),
        accountNumber: z.string(),
      }),
    ),
  })
  .meta({ id: 'CheckInDetails' });

export const ConfirmAndCheckInBody = z.object({
  voucherId: Id,
  reviewedReceiptId: Id.meta({ description: 'Must still be the latest receipt' }),
  verifiedPaymentReference: VerifyPurchaseBody.shape.verifiedPaymentReference,
  paymentDestinationId: VerifyPurchaseBody.shape.verifiedPaymentDestinationId,
  receivedAmountKobo: Kobo,
  acknowledgedShortenedMinutes: z
    .int()
    .nonnegative()
    .optional()
    .meta({ description: 'Required when the hourly access would be shortened by closing (§4.2)' }),
});

export const ConfirmAndCheckInResult = z
  .object({
    alreadyActivated: z.boolean(),
    session: AdminSession,
    checkIn: CheckIn,
  })
  .meta({ id: 'ConfirmAndCheckInResult' });
