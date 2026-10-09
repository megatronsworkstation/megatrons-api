import type { z } from 'zod';
import { config } from '../../config/index.js';
import type { checkIns, usageSessions, users } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { hourlyAccess, openingStatus } from '../../lib/time.js';
import type { PlanSnapshot } from '../../types/snapshots.js';
import type { AdminSession, CheckIn, ProposedAccess, UsageSession } from './schemas.js';

export type SessionRow = typeof usageSessions.$inferSelect;
export type CheckInRow = typeof checkIns.$inferSelect;
export type CustomerRow = typeof users.$inferSelect;
export const userRef = (user: CustomerRow) => ({ id: user.id, name: user.name, email: user.email, phone: user.phone });

export function sessionKind(plan: PlanSnapshot): 'HOURLY' | 'SINGLE_DAY' | 'ATTENDANCE_DAYS' {
  if (!Number.isSafeInteger(plan.durationValue) || plan.durationValue < 1
    || (plan.durationUnit === 'HOURS' && plan.durationValue > 24)
    || (plan.durationUnit === 'DAYS' && plan.durationValue > 1 && plan.dayCountingMode !== 'ATTENDANCE_DAYS')) {
    throw new AppError('INVALID_STATE', 'These saved plan terms are not supported. Contact support.');
  }
  return plan.durationUnit === 'HOURS' ? 'HOURLY' : plan.durationValue === 1 ? 'SINGLE_DAY' : 'ATTENDANCE_DAYS';
}

export function proposedAccess(plan: PlanSnapshot, now: Date): z.output<typeof ProposedAccess> {
  const kind = sessionKind(plan);
  const { hours, isOpen } = openingStatus(now, config.schedule);
  if (!isOpen || !hours) throw new AppError('OUTSIDE_OPENING_HOURS', 'Check-in is available only during opening hours.');
  const hourly = kind === 'HOURLY' ? hourlyAccess(now, plan.durationValue, hours.closesAt) : null;
  if (hourly?.shortened && config.lateHourlyPolicy === 'BLOCK_LATE_ACTIVATION') {
    throw new AppError('INSUFFICIENT_TIME_BEFORE_CLOSING', 'There is not enough time for the full hourly plan before closing.');
  }
  return {
    kind, startsAt: now.toISOString(), closesAt: hours.closesAt.toISOString(),
    expiresAt: kind === 'ATTENDANCE_DAYS' ? null : (hourly?.expiresAt ?? hours.closesAt).toISOString(),
    requestedMinutes: hourly ? plan.durationValue * 60 : null,
    grantedMinutes: hourly?.grantedMinutes ?? null, shortened: hourly?.shortened ?? false,
    daysTotal: kind === 'HOURLY' ? null : plan.durationValue,
  };
}

export function requireShortenedAcknowledgement(access: z.output<typeof ProposedAccess>, minutes?: number) {
  if (access.shortened && minutes !== access.grantedMinutes) {
    throw new AppError('VALIDATION_ERROR', 'Confirm the current shortened access time before activating.', {
      'body.acknowledgedShortenedMinutes': [`Must equal the current ${access.grantedMinutes} granted minutes.`],
    }, { proposedAccess: access });
  }
}

export const effectiveStatus = (row: SessionRow, now: Date) =>
  row.status === 'ACTIVE' && row.expiresAt && now >= row.expiresAt ? 'EXPIRED' as const : row.status;

export function checkInView(row: CheckInRow): z.output<typeof CheckIn> {
  return { id: row.id, usageSessionId: row.usageSessionId, businessDate: row.businessDate,
    checkedInAt: row.checkedInAt.toISOString(), accessEndsAt: row.accessEndsAt.toISOString(),
    closingAt: row.closingAt.toISOString() };
}

export function sessionView(row: SessionRow, today: CheckInRow | null, now: Date): z.output<typeof UsageSession> {
  const kind = sessionKind(row.planSnapshot);
  const status = effectiveStatus(row, now);
  const attendingToday = status === 'ACTIVE' && !!today && now < today.accessEndsAt;
  const deadline = today
    ? row.expiresAt && row.expiresAt < today.accessEndsAt ? row.expiresAt : today.accessEndsAt
    : row.expiresAt;
  const end = row.terminatedAt && (!deadline || row.terminatedAt < deadline) ? row.terminatedAt : deadline;
  const daysTotal = kind === 'HOURLY' ? null : row.planSnapshot.durationValue;
  const daysRemaining = daysTotal === null ? null : Math.max(0, daysTotal - (row.daysUsed ?? 0));
  const displayText = status === 'TERMINATED' ? 'This session was ended by staff.'
    : status === 'EXPIRED' ? 'This session has expired.'
      : kind === 'HOURLY' ? 'Your hourly access ends at the saved deadline.'
        : kind === 'SINGLE_DAY' ? 'Your day pass ends at closing.'
          : `${row.daysUsed ?? 0} of ${daysTotal} attendance days used. ${daysRemaining} remaining.`;
  return {
    id: row.id, status: row.status, effectiveStatus: status, plan: row.planSnapshot,
    voucherId: row.voucherId, purchaseId: row.purchaseSessionId, startedAt: row.startedAt.toISOString(),
    startBusinessDate: row.startBusinessDate, expiresAt: row.expiresAt?.toISOString() ?? null,
    currentAccessEndsAt: end?.toISOString() ?? null, shortenedFromMinutes: row.shortenedFromMinutes,
    terminatedAt: row.terminatedAt?.toISOString() ?? null, terminationReason: row.terminationReason,
    progress: { kind, daysUsed: row.daysUsed, daysTotal, daysRemaining,
      remainingSeconds: status !== 'ACTIVE' ? 0 : end ? Math.max(0, Math.floor((end.getTime() - now.getTime()) / 1000)) : null,
      attendingToday, displayText },
  };
}

export const adminSessionView = (row: SessionRow, customer: CustomerRow, today: CheckInRow | null, now: Date): z.output<typeof AdminSession> =>
  ({ ...sessionView(row, today, now), customer: userRef(customer) });
