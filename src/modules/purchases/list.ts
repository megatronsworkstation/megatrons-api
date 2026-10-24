import { and, desc, eq, gte, ilike, lt, or, sql, type SQL } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { purchaseSessions, users } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { keyset, toPage } from '../../lib/pagination.js';
import { businessDateRange } from '../../lib/time.js';
import type { AdminListPurchasesQuery } from './schemas.js';
import { adminPurchaseDetail } from './writes.js';

/** Page whole orders before loading their items; an order can cross a row-page boundary. */
export async function listOrders(query: typeof AdminListPurchasesQuery._output) {
  const db = getDb();
  const filters: SQL[] = [];
  if (query.status) filters.push(eq(purchaseSessions.status, query.status));
  if (query.userId) filters.push(eq(purchaseSessions.userId, query.userId));
  if (query.planId) filters.push(eq(purchaseSessions.planId, query.planId));
  if (query.search) {
    const search = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`;
    filters.push(
      or(
        ilike(purchaseSessions.paymentReference, search),
        ilike(users.email, search),
        ilike(users.name, search),
      )!,
    );
  }
  for (const [column, from, to] of [
    [purchaseSessions.submittedAt, query.submittedFrom, query.submittedTo],
    [purchaseSessions.reviewedAt, query.reviewedFrom, query.reviewedTo],
  ] as const) {
    const range = businessDateRange(from, to);
    if (range.gte) filters.push(gte(column, range.gte));
    if (range.lt) filters.push(lt(column, range.lt));
  }
  const sort = sql<Date>`date_trunc('milliseconds', coalesce(${purchaseSessions[query.sort]}, ${purchaseSessions.createdAt}))`;
  const orders = db
    .selectDistinctOn([purchaseSessions.userId, purchaseSessions.paymentReference], {
      id: purchaseSessions.id,
      userId: purchaseSessions.userId,
      reference: purchaseSessions.paymentReference,
      sortAt: sort.as('sort_at'),
    })
    .from(purchaseSessions)
    .innerJoin(users, eq(users.id, purchaseSessions.userId))
    .where(and(...filters))
    .orderBy(
      purchaseSessions.userId,
      purchaseSessions.paymentReference,
      desc(sort),
      desc(purchaseSessions.id),
    )
    .as('orders');
  const paging = keyset({
    sortColumn: orders.sortAt,
    idColumn: orders.id,
    dir: query.order,
    cursor: query.cursor,
    parse: (value) => {
      const date = new Date(String(value));
      if (!Number.isFinite(date.getTime()))
        throw new AppError('VALIDATION_ERROR', 'Invalid cursor.');
      return date;
    },
  });
  const representatives = await db
    .select()
    .from(orders)
    .where(paging.where)
    .orderBy(...paging.orderBy)
    .limit(query.limit + 1);
  const page = toPage(representatives, query.limit, (row) => row.sortAt);
  const items = [];
  for (const order of page.items) {
    const rows = await db
      .select()
      .from(purchaseSessions)
      .where(
        and(
          eq(purchaseSessions.userId, order.userId),
          eq(purchaseSessions.paymentReference, order.reference),
        ),
      )
      .orderBy(purchaseSessions.id);
    const p = rows.find((row) => row.id === order.id)!;
    const [customer] = await db.select().from(users).where(eq(users.id, p.userId));
    const detail = await adminPurchaseDetail(db, p);
    const amount = rows.reduce((sum, row) => sum + row.expectedAmountKobo, 0);
    items.push({
      ...detail,
      customer: {
        id: customer!.id,
        email: customer!.email,
        name: customer!.name,
        phone: customer!.phone,
      },
      plan: {
        ...detail.plan,
        title:
          rows.length === 1
            ? detail.plan.title
            : rows.map((row) => row.planSnapshot.title).join(', '),
      },
      paymentReference: p.paymentReference,
      expectedAmountKobo: amount,
      paymentInstructions: { ...detail.paymentInstructions, amountKobo: amount },
      latestReceipt: detail.latestReceipt,
      hasDuplicateReceipt: detail.hasDuplicateReceipt,
      receiptImageUrl: null,
    });
  }
  return { items, nextCursor: page.nextCursor };
}
