import { TZDate } from '@date-fns/tz';
import type { AppConfig, Weekday } from '../config/app-config.js';

/**
 * All business-date logic (§4.1). Timestamps are stored in UTC; business dates,
 * schedules and date filters use WAT (Africa/Lagos, UTC+1). Never use the server's
 * local timezone: these helpers give the same answers regardless of process TZ.
 */
export const BUSINESS_TZ = 'Africa/Lagos';

const WEEKDAYS: Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** WAT business date (YYYY-MM-DD) for an instant. */
export function businessDate(at: Date): string {
  const d = new TZDate(at.getTime(), BUSINESS_TZ);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseDate(date: string): [number, number, number] {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error(`Invalid business date: ${date}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function parseHm(hm: string): [number, number] {
  const [h, m] = hm.split(':').map(Number);
  return [h ?? 0, m ?? 0];
}

/** UTC instant for a wall-clock time on a WAT business date. */
export function watInstant(date: string, hm: string): Date {
  const [y, mo, d] = parseDate(date);
  const [h, mi] = parseHm(hm);
  return new Date(new TZDate(y, mo - 1, d, h, mi, 0, 0, BUSINESS_TZ).getTime());
}

/** Start of a WAT business date as a UTC instant (for inclusive-start date filters, §7). */
export function startOfBusinessDate(date: string): Date {
  return watInstant(date, '00:00');
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = parseDate(date);
  const utc = new Date(Date.UTC(y, m - 1, d + days));
  return utc.toISOString().slice(0, 10);
}

export function weekdayOf(date: string): Weekday {
  const [y, m, d] = parseDate(date);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
}

/** Whole calendar days from `from` to `to` (both WAT dates). */
export function daysBetween(from: string, to: string): number {
  const [y1, m1, d1] = parseDate(from);
  const [y2, m2, d2] = parseDate(to);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

export interface DayHours {
  date: string;
  opensAt: Date;
  closesAt: Date;
}

/** Operating hours for a WAT date, or null when closed. Overrides win over the weekly schedule. */
export function hoursFor(date: string, schedule: AppConfig['schedule']): DayHours | null {
  const override = schedule.overrides.find((o) => o.date === date);
  if (override) {
    // Only `closed: true` closes the day; `closed: false` with hours is an open day.
    if (('closed' in override && override.closed) || !('open' in override)) return null;
    return {
      date,
      opensAt: watInstant(date, override.open),
      closesAt: watInstant(date, override.close),
    };
  }
  const day = schedule.weekly[weekdayOf(date)];
  if (day === 'closed') return null;
  return { date, opensAt: watInstant(date, day.open), closesAt: watInstant(date, day.close) };
}

/**
 * Hours for the business date containing `now`, plus whether `now` is inside them.
 * Opening is inclusive, closing exclusive: at exactly closing, access fails (§4.1).
 */
export function openingStatus(now: Date, schedule: AppConfig['schedule']) {
  const date = businessDate(now);
  const hours = hoursFor(date, schedule);
  const isOpen = !!hours && now >= hours.opensAt && now < hours.closesAt;
  return { date, hours, isOpen };
}

/** True while access is still valid. Deadlines are exclusive (§4.1). */
export function isBeforeDeadline(now: Date, deadline: Date | null | undefined): boolean {
  return deadline == null || now < deadline;
}

export interface HourlyAccess {
  requestedEnd: Date;
  sameDayEnd: Date;
  expiresAt: Date;
  /** Minutes actually granted. */
  grantedMinutes: number;
  /** True when closing cuts the purchased duration short. */
  shortened: boolean;
}

/** §4.2 — hourly plans run continuously and end within the activation date. */
export function hourlyAccess(startedAt: Date, durationHours: number, closesAt: Date): HourlyAccess {
  const requestedEnd = new Date(startedAt.getTime() + durationHours * 3_600_000);
  const expiresAt = requestedEnd <= closesAt ? requestedEnd : closesAt;
  return {
    requestedEnd,
    sameDayEnd: closesAt,
    expiresAt,
    grantedMinutes: Math.max(0, Math.floor((expiresAt.getTime() - startedAt.getTime()) / 60_000)),
    shortened: expiresAt < requestedEnd,
  };
}

/** Converts an inclusive WAT date range to a UTC [start, endExclusive) interval (§7). */
export function businessDateRange(from?: string, to?: string) {
  return {
    gte: from ? startOfBusinessDate(from) : undefined,
    lt: to ? startOfBusinessDate(addDays(to, 1)) : undefined,
  };
}
