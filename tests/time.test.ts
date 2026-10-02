import { describe, expect, it } from 'vitest';
import { parseAppConfig } from '../src/config/app-config.js';
import rawConfig from '../megatron.config.js';
import {
  addDays,
  businessDate,
  businessDateRange,
  daysBetween,
  hoursFor,
  hourlyAccess,
  openingStatus,
  watInstant,
  weekdayOf,
} from '../src/lib/time.js';

const config = parseAppConfig(rawConfig);
const schedule = config.schedule;

describe(`WAT time helpers (process TZ=${process.env.TZ ?? 'system'})`, () => {
  it('uses WAT for the business date across the UTC midnight boundary', () => {
    expect(businessDate(new Date('2026-10-02T22:59:59Z'))).toBe('2026-10-02');
    expect(businessDate(new Date('2026-10-02T23:00:00Z'))).toBe('2026-10-03'); // 00:00 WAT
  });

  it('builds WAT wall-clock instants as UTC+1', () => {
    expect(watInstant('2026-10-02', '09:00').toISOString()).toBe('2026-10-02T08:00:00.000Z');
    expect(watInstant('2026-10-02', '20:00').toISOString()).toBe('2026-10-02T19:00:00.000Z');
  });

  it('handles date arithmetic and weekdays', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(daysBetween('2026-10-02', '2026-10-09')).toBe(7);
    expect(weekdayOf('2026-10-04')).toBe('sun');
    expect(weekdayOf('2026-10-05')).toBe('mon');
  });

  it('applies the configured schedule: Mon–Sat 09:00–20:00, Sunday closed', () => {
    expect(hoursFor('2026-10-04', schedule)).toBeNull(); // Sunday
    const sat = hoursFor('2026-10-03', schedule)!;
    expect(sat.opensAt.toISOString()).toBe('2026-10-03T08:00:00.000Z');
    expect(sat.closesAt.toISOString()).toBe('2026-10-03T19:00:00.000Z');
  });

  it('lets overrides win over the weekly schedule', () => {
    const withOverrides = {
      ...schedule,
      overrides: [
        { date: '2026-12-25', closed: true as const },
        { date: '2026-12-24', open: '09:00', close: '16:00' },
      ],
    };
    expect(hoursFor('2026-12-25', withOverrides)).toBeNull();
    expect(hoursFor('2026-12-24', withOverrides)!.closesAt.toISOString()).toBe(
      '2026-12-24T15:00:00.000Z',
    );
  });

  it('treats opening as inclusive and closing as exclusive', () => {
    expect(openingStatus(new Date('2026-10-02T07:59:59Z'), schedule).isOpen).toBe(false);
    expect(openingStatus(new Date('2026-10-02T08:00:00Z'), schedule).isOpen).toBe(true);
    expect(openingStatus(new Date('2026-10-02T18:59:59Z'), schedule).isOpen).toBe(true);
    expect(openingStatus(new Date('2026-10-02T19:00:00Z'), schedule).isOpen).toBe(false);
  });

  it('computes hourly access, shortening at closing', () => {
    const closes = watInstant('2026-10-02', '20:00');
    const full = hourlyAccess(watInstant('2026-10-02', '10:00'), 4, closes);
    expect(full.shortened).toBe(false);
    expect(full.grantedMinutes).toBe(240);

    const late = hourlyAccess(watInstant('2026-10-02', '18:30'), 4, closes);
    expect(late.shortened).toBe(true);
    expect(late.expiresAt.toISOString()).toBe(closes.toISOString());
    expect(late.grantedMinutes).toBe(90);
  });

  it('converts inclusive WAT date filters to a UTC half-open interval', () => {
    const r = businessDateRange('2026-10-01', '2026-10-02');
    expect(r.gte!.toISOString()).toBe('2026-09-30T23:00:00.000Z');
    expect(r.lt!.toISOString()).toBe('2026-10-02T23:00:00.000Z');
  });
});
