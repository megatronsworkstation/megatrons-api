import { and, asc, desc, eq, gt, lt, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { AppError } from './errors.js';

/**
 * Keyset pagination (§7): stable order by (sortField, id), opaque cursor.
 * Cursors encode the last row's sort value and id.
 */
export type SortDir = 'asc' | 'desc';

interface CursorPayload {
  v: string | number | null;
  id: string;
}

export function encodeCursor(value: unknown, id: string): string {
  const v = value instanceof Date ? value.toISOString() : (value as string | number | null);
  return Buffer.from(JSON.stringify({ v, id } satisfies CursorPayload)).toString('base64url');
}

export function decodeCursor(cursor: string): CursorPayload {
  if (!cursor || cursor === '0') return { v: null, id: '' };
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as CursorPayload;
    if (typeof parsed?.id !== 'string') throw new Error();
    return parsed;
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Invalid cursor.', { cursor: ['Invalid cursor.'] });
  }
}

/**
 * WHERE clause for rows after the cursor, plus ORDER BY. `parse` converts the
 * cursor's JSON value back into the column's type (e.g. Date for timestamps).
 */
export function keyset<T>(opts: {
  sortColumn: AnyColumn | SQL | SQL.Aliased;
  idColumn: AnyColumn;
  dir: SortDir;
  cursor?: string;
  parse?: (v: string | number | null) => T;
}): { where?: SQL; orderBy: SQL[] } {
  const { idColumn, dir } = opts;
  const sortColumn =
    'dataType' in opts.sortColumn && opts.sortColumn.dataType === 'date'
      ? sql`date_trunc('milliseconds', ${opts.sortColumn})`
      : opts.sortColumn;
  const orderBy =
    dir === 'asc' ? [asc(sortColumn), asc(idColumn)] : [desc(sortColumn), desc(idColumn)];
  if (!opts.cursor || opts.cursor === '0') return { orderBy };
  const c = decodeCursor(opts.cursor);
  const value = opts.parse ? opts.parse(c.v) : c.v;
  const cmp = dir === 'asc' ? gt : lt;
  return {
    where: or(
      cmp(sql`${sortColumn}`, value),
      and(eq(sql`${sortColumn}`, value), cmp(idColumn, c.id)),
    ),
    orderBy,
  };
}

/** Fetch `limit + 1` rows, then call this to split into a page and the next cursor. */
export function toPage<R extends { id: string }>(
  rows: R[],
  limit: number,
  sortValue: (row: R) => unknown,
): { items: R[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > limit && last ? encodeCursor(sortValue(last), last.id) : null,
  };
}
