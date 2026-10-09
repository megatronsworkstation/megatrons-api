import { and, gte, lt, type AnyColumn } from 'drizzle-orm';
import type { z } from 'zod';
import { businessDateRange } from './time.js';

/** Search treats LIKE syntax as literal input. Values remain bound SQL parameters. */
export const literalSearch = (value?: string) => value ? `%${value.replace(/[\\%_]/g, '\\$&')}%` : undefined;

export function dateFilter(column: AnyColumn, from?: string, to?: string) {
  const range = businessDateRange(from, to);
  return and(range.gte ? gte(column, range.gte) : undefined, range.lt ? lt(column, range.lt) : undefined);
}

export const validateDateRanges = (...pairs: [string, string][]) =>
  (input: Record<string, unknown>, ctx: z.RefinementCtx) => {
    for (const [from, to] of pairs) {
      const start = input[from];
      const end = input[to];
      if (typeof start === 'string' && typeof end === 'string' && start > end) {
        ctx.addIssue({ code: 'custom', path: [to], message: `Must be on or after ${from}` });
      }
    }
  };
