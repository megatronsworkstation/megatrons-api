import { and, asc, desc, eq, gt, isNull, lt, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { AppError } from './errors.js';
import { sha256Hex } from './crypto.js';
import { stableStringify } from './normalize.js';

const Cursor = z.object({
  version: z.literal(1), scope: z.string(), id: z.uuid(),
  value: z.string().max(200).refine((value) => !value.includes('\0')).nullable(),
});

/** Scoped keysets with exact database timestamps and nulls last in either order. */
function valuePage(input: {
  column: AnyColumn; idColumn: AnyColumn; order: 'asc' | 'desc'; cursor?: string;
  scope: unknown; nullable?: boolean; kind: 'timestamp' | 'text';
}) {
  const scope = sha256Hex(stableStringify(input.scope));
  const cmp = input.order === 'asc' ? gt : lt;
  let where: SQL | undefined;
  if (input.cursor) {
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(input.cursor)) throw new Error();
      const cursor = Cursor.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')));
      if (cursor.scope !== scope || (!input.nullable && cursor.value === null)) throw new Error();
      if (input.kind === 'timestamp' && cursor.value !== null) {
        z.iso.datetime().refine((value) => !value.startsWith('0000-')).parse(cursor.value);
      }
      const value = input.kind === 'timestamp' ? sql`${cursor.value}::timestamptz` : sql`${cursor.value}::text`;
      where = cursor.value === null
        ? and(isNull(input.column), cmp(input.idColumn, cursor.id))
        : or(
          cmp(input.column, value),
          and(eq(input.column, value), cmp(input.idColumn, cursor.id)),
          input.nullable ? isNull(input.column) : undefined,
        );
    } catch {
      throw new AppError('VALIDATION_ERROR', 'Invalid list cursor.', {
        'query.cursor': ['Use a cursor from the same account, filters and ordering.'],
      });
    }
  }
  return {
    where,
    orderBy: [
      sql`${input.column} ${input.order === 'asc' ? sql`asc` : sql`desc`} nulls last`,
      input.order === 'asc' ? asc(input.idColumn) : desc(input.idColumn),
    ],
    cursor: (id: string, value: string | null) =>
      Buffer.from(JSON.stringify({ version: 1, scope, id, value })).toString('base64url'),
  };
}

type PageInput = Omit<Parameters<typeof valuePage>[0], 'kind'>;
export const timestampPage = (input: PageInput) => valuePage({ ...input, kind: 'timestamp' });
export const textPage = (input: PageInput) => valuePage({ ...input, kind: 'text' });

/** SQL text avoids losing PostgreSQL microseconds through JavaScript Date. */
export const timestampValue = (column: AnyColumn) =>
  sql<string | null>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
