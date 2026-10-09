import { and, eq, ilike, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../../db/client.js';
import { plans, planTypes } from '../../db/schema/catalog.js';
import { sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { stableStringify } from '../../lib/normalize.js';
import { encodeCursor, keyset } from '../../lib/pagination.js';
import type { AdminListPlansQuery } from './schemas.js';

type Query = z.output<typeof AdminListPlansQuery>;
const Cursor = z.object({
  version: z.literal(1),
  scope: z.string(),
  id: z.uuid(),
  value: z.union([z.string(), z.number()]),
});

/** The scope excludes page size so callers can change limit between pages. */
function scope(query: Query, audience: 'public' | 'admin'): string {
  return sha256Hex(stableStringify({
    audience,
    search: query.search ?? '',
    status: audience === 'public' ? 'ACTIVE' : query.status ?? null,
    durationUnit: query.durationUnit ?? null,
    sort: query.sort,
    order: query.order,
  }));
}

function readCursor(query: Query, queryScope: string): string | undefined {
  if (!query.cursor) return undefined;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(query.cursor)) throw new Error();
    const cursor = Cursor.parse(JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')));
    if (cursor.scope !== queryScope) throw new Error();
    if (query.sort === 'priceKobo') z.number().int().positive().parse(cursor.value);
    else if (query.sort === 'createdAt') {
      const value = z.iso.datetime().parse(cursor.value);
      if (value.startsWith('0000-')) throw new Error();
    } else z.string().min(1).max(80).refine((value) => !value.includes('\0')).parse(cursor.value);
    return encodeCursor(cursor.value, cursor.id);
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Invalid catalog cursor.', {
      'query.cursor': ['Use a cursor from the same catalog filters and ordering.'],
    });
  }
}

export async function listPlans(db: Executor, query: Query, audience: 'public' | 'admin') {
  const queryScope = scope(query, audience);
  const sortColumn = query.sort === 'priceKobo' ? plans.priceKobo
    : query.sort === 'title' ? plans.title : plans.createdAt;
  const paging = keyset({
    sortColumn,
    idColumn: plans.id,
    dir: query.order,
    cursor: readCursor(query, queryScope),
    // Keep PostgreSQL's microseconds: converting the cursor to Date would truncate
    // them and could return the last row again on the next page.
    parse: (value) => query.sort === 'createdAt' ? sql`${value}::timestamptz` : value,
  });
  // LIKE wildcards in a search term are literal user input.
  const search = query.search?.replace(/[\\%_]/g, '\\$&');
  const rows = await db.select({
    plan: plans,
    perks: planTypes.perks,
    createdAtCursor: sql<string>`to_char(${plans.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  })
    .from(plans)
    .leftJoin(planTypes, eq(planTypes.name, plans.tier))
    .where(and(
      audience === 'public' ? eq(plans.status, 'ACTIVE')
        : query.status ? eq(plans.status, query.status) : undefined,
      query.durationUnit ? eq(plans.durationUnit, query.durationUnit) : undefined,
      search ? ilike(plans.title, `%${search}%`) : undefined,
      paging.where,
    ))
    .orderBy(...paging.orderBy)
    .limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items[items.length - 1];
  const value = query.sort === 'createdAt' ? last?.createdAtCursor : last?.plan[query.sort];
  const nextCursor = rows.length > query.limit && last
    ? Buffer.from(JSON.stringify({
      version: 1,
      scope: queryScope,
      id: last.plan.id,
      value,
    })).toString('base64url') : null;
  return { items, nextCursor };
}
