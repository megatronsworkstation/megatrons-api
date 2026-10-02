import { describe, expect, it } from 'vitest';
import { parseAppConfig } from '../src/config/app-config.js';
import rawConfig from '../megatron.config.js';
import {
  decrypt,
  encrypt,
  generateVoucherCode,
  normalizeVoucherCode,
  voucherCodeHash,
} from '../src/lib/crypto.js';
import { decodeCursor, encodeCursor } from '../src/lib/pagination.js';
import { stableStringify } from '../src/lib/normalize.js';

describe('crypto', () => {
  it('round-trips encrypted voucher codes', () => {
    const code = generateVoucherCode();
    expect(code).toMatch(/^MGV-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(decrypt(encrypt(code))).toBe(code);
  });

  it('matches codes typed loosely by staff', () => {
    const code = 'MGV-7K3Q-9PXA-2D10';
    expect(voucherCodeHash('mgv 7k3q 9pxa 2dio')).toBe(voucherCodeHash(code));
    expect(normalizeVoucherCode('7K3Q9PXA2D10')).toBe(normalizeVoucherCode(code));
  });
});

describe('pagination cursors', () => {
  it('round-trips', () => {
    const d = new Date('2026-10-02T10:00:00Z');
    expect(decodeCursor(encodeCursor(d, 'abc'))).toEqual({ v: d.toISOString(), id: 'abc' });
  });
  it('rejects garbage with VALIDATION_ERROR', () => {
    expect(() => decodeCursor('not-a-cursor')).toThrowError(/Invalid cursor/);
  });
});

describe('stableStringify', () => {
  it('ignores key order and undefined', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: undefined } })).toBe(
      stableStringify({ a: { d: 2 }, b: 1 }),
    );
  });
});

describe('megatron.config.ts', () => {
  it('is valid', () => {
    const cfg = parseAppConfig(rawConfig);
    expect(cfg.schedule.weekly.sun).toBe('closed');
    expect(cfg.dayCountingMode).toBe('ATTENDANCE_DAYS');
    expect(cfg.lateHourlyPolicy).toBe('ALLOW_SHORTENED_WITH_ACK');
  });
  it('rejects a bad schedule', () => {
    const bad = {
      ...rawConfig,
      schedule: {
        ...rawConfig.schedule,
        weekly: { ...rawConfig.schedule.weekly, mon: { open: '20:00', close: '09:00' } },
      },
    };
    expect(() => parseAppConfig(bad)).toThrowError(/open must be before close/);
  });
});
