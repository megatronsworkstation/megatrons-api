import { z } from 'zod';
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
import { AdminPurchaseDetail, AdminReceiptMeta } from '../purchases/schemas.js';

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
    planSnapshot: PlanSnapshotSchema.optional(),
    purchaseId: Id,
    startedAt: Timestamp,
    startBusinessDate: BusinessDate,
    expiresAt: Timestamp.nullable().meta({
      description: 'Null for attendance-day plans until the final day starts',
    }),
    currentAccessEndsAt: Timestamp.nullable(),
    todayClosingAt: Timestamp.nullable().optional(),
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
    unusedVoucherCount: z.int().meta({ description: 'For the unused purchase note' }),
  })
  .meta({ id: 'ActiveSessionResponse' });

export const ListMySessionsQuery = PageQuery.extend({
  status: z.enum(['EXPIRED', 'TERMINATED']).optional(),
  startedFrom: BusinessDate.optional(),
  startedTo: BusinessDate.optional(),
});

// ---- Admin ----

export const AdminSession = UsageSession.extend({
  customer: UserRef,
  authorizedBy: z.string().optional(),
  paymentReference: z.string().optional(),
}).meta({ id: 'AdminSession' });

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
  terminatedBy: UserRef.nullable(),
}).meta({ id: 'AdminSessionDetail' });

export const AdminListActiveSessionsQuery = PageQuery.extend({
  userId: Id.optional(),
  planId: Id.optional(),
  search: z.string().trim().max(100).optional(),
});

export const AdminListPastSessionsQuery = AdminListActiveSessionsQuery.extend({
  status: z.enum(['ACTIVE', 'EXPIRED', 'TERMINATED']).optional(),
  startedFrom: BusinessDate.optional(),
  startedTo: BusinessDate.optional(),
});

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
  paymentReference: z.string().optional(),
}).meta({ id: 'TodayCheckIn' });

export const CheckInExistingResult = z
  .object({
    created: z.boolean().meta({ description: "False when today's record already existed" }),
    checkIn: CheckIn,
    session: AdminSession,
  })
  .meta({ id: 'CheckInResult' });

export const TerminateSessionBody = z.object({ reason: Reason.optional() });

// ---- First check-in (§3.4, §9.4) ----

export const CheckInLookupParams = z.object({
  purchaseId: Id,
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
    shortened: z.boolean().meta({
      description:
        'Admin must send acknowledgedShortenedMinutes: the grantedMinutes shown to the customer. Up to 5 minutes more than the time left at activation is accepted.',
    }),
    daysTotal: z.int().nullable(),
  })
  .meta({ id: 'ProposedAccess' });

export const CheckInDetails = z
  .object({
    serverNow: Timestamp,
    customer: UserRef.extend({ status: z.string() }),
    purchase: AdminPurchaseDetail.pick({
      id: true,
      status: true,
      plan: true,
      expectedAmountKobo: true,
      paymentReference: true,
      paymentInstructions: true,
      submittedAt: true,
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
  purchaseId: Id,
  reviewedReceiptId: Id.meta({ description: 'Must still be the latest receipt' }),
  verifiedPaymentReference: z.string().trim().min(4).max(100).meta({
    description: 'Bank transaction id of the incoming transfer (not the customer narration)',
  }),
  paymentDestinationId: z.string().meta({ description: 'Config id of the receiving account' }),
  receivedAmountKobo: z.int().positive(),
  acknowledgedShortenedMinutes: z.int().nonnegative().optional().meta({
    description:
      'Required when the hourly access would be shortened by closing (§4.2): the grantedMinutes shown to the customer. Accepted if it is the minutes left at activation or up to 5 more.',
  }),
});

export const ConfirmAndCheckInResult = z
  .object({
    alreadyActivated: z.boolean(),
    session: AdminSession,
    checkIn: CheckIn,
  })
  .meta({ id: 'ConfirmAndCheckInResult' });
