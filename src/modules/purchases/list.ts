import { and, desc, eq, gte, ilike, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { deskSales, purchaseReceipts, purchaseSessions, usageSessions, users } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { keyset, toPage } from '../../lib/pagination.js';
import { businessDateRange } from '../../lib/time.js';
import { AdminPurchase, type AdminListPurchasesQuery } from './schemas.js';

const RECEIPT_OPEN_STATUSES = ['AWAITING_RECEIPT', 'PENDING_VERIFICATION', 'REJECTED'];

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

  if (page.items.length === 0) {
    return { items: [], nextCursor: null };
  }

  // 1. Batch fetch all purchase session rows for these orders
  const references = page.items.map((o) => o.reference);
  const userIds = page.items.map((o) => o.userId);
  const allRows = await db
    .select()
    .from(purchaseSessions)
    .where(
      and(
        inArray(purchaseSessions.paymentReference, references),
        inArray(purchaseSessions.userId, userIds),
      ),
    )
    .orderBy(purchaseSessions.id);

  // Group purchase rows by order key
  const rowsByOrder = new Map<string, typeof allRows>();
  const purchaseIds: string[] = [];
  const customerIdsSet = new Set<string>();
  const reviewerIdsSet = new Set<string>();

  for (const r of allRows) {
    const key = `${r.userId}:${r.paymentReference}`;
    const group = rowsByOrder.get(key) ?? [];
    group.push(r);
    rowsByOrder.set(key, group);
    purchaseIds.push(r.id);
    customerIdsSet.add(r.userId);
    if (r.reviewedBy) reviewerIdsSet.add(r.reviewedBy as string);
  }

  // 2. Batch fetch users (customers & reviewers)
  const allUserIds = [...new Set([...customerIdsSet, ...reviewerIdsSet])];
  const allUsers = allUserIds.length > 0
    ? await db.select().from(users).where(inArray(users.id, allUserIds))
    : [];
  const usersMap = new Map(allUsers.map((u) => [u.id, u]));
  const userRef = (u: typeof users.$inferSelect) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
  });

  // 3. Batch fetch usage sessions
  const allUsageSessions = purchaseIds.length > 0
    ? await db
        .select({
          id: usageSessions.id,
          status: usageSessions.status,
          expiresAt: usageSessions.expiresAt,
          daysUsed: usageSessions.daysUsed,
          purchaseSessionId: usageSessions.purchaseSessionId,
        })
        .from(usageSessions)
        .where(inArray(usageSessions.purchaseSessionId, purchaseIds))
    : [];
  const usageByPurchase = new Map(allUsageSessions.map((s) => [s.purchaseSessionId, s]));

  // 4. Batch fetch receipts
  const allReceipts = purchaseIds.length > 0
    ? await db
        .select()
        .from(purchaseReceipts)
        .where(inArray(purchaseReceipts.purchaseSessionId, purchaseIds))
    : [];

  const receiptsByPurchase = new Map<string, typeof allReceipts>();
  const checksumsSet = new Set<string>();
  for (const rc of allReceipts) {
    if (rc.purchaseSessionId) {
      const group = receiptsByPurchase.get(rc.purchaseSessionId) ?? [];
      group.push(rc);
      receiptsByPurchase.set(rc.purchaseSessionId, group);
    }
    if (rc.checksum) checksumsSet.add(rc.checksum);
    if (rc.reviewedBy) reviewerIdsSet.add(rc.reviewedBy);
  }

  // 5. Batch fetch duplicate receipt indicators
  const checksums = [...checksumsSet];
  type DuplicateEntry = {
    checksum: string;
    receiptId: string;
    purchaseId: string;
    userId: string;
    paymentReference: string;
  };
  const duplicatesMap = new Map<string, DuplicateEntry[]>();
  if (checksums.length > 0) {
    const dupRows = await db
      .select({
        checksum: purchaseReceipts.checksum,
        receiptId: purchaseReceipts.id,
        purchaseId: purchaseSessions.id,
        userId: purchaseSessions.userId,
        paymentReference: purchaseSessions.paymentReference,
      })
      .from(purchaseReceipts)
      .innerJoin(purchaseSessions, eq(purchaseSessions.latestReceiptId, purchaseReceipts.id))
      .where(inArray(purchaseReceipts.checksum, checksums));

    for (const d of dupRows) {
      if (!d.checksum) continue;
      const list = duplicatesMap.get(d.checksum) ?? [];
      list.push(d as DuplicateEntry);
      duplicatesMap.set(d.checksum, list);
    }
  }

  // 6. Batch fetch desk sales
  const allDeskSales = purchaseIds.length > 0
    ? await db
        .select({ sale: deskSales, seller: users })
        .from(deskSales)
        .innerJoin(users, eq(users.id, deskSales.soldBy))
        .where(inArray(deskSales.purchaseSessionId, purchaseIds))
    : [];
  const deskSaleByPurchase = new Map(allDeskSales.map((d) => [d.sale.purchaseSessionId, d]));

  const items = [];
  const now = new Date();
  const expiredSessionsToUpdate: string[] = [];

  for (const order of page.items) {
    const key = `${order.userId}:${order.reference}`;
    const rows = rowsByOrder.get(key) ?? [];
    const p = rows.find((row) => row.id === order.id) ?? rows[0];
    if (!p) continue;

    const customer = usersMap.get(p.userId);
    const session = usageByPurchase.get(p.id);

    // Collect all receipts for this order's items
    const orderReceipts: typeof allReceipts = [];
    for (const row of rows) {
      const rcs = receiptsByPurchase.get(row.id) ?? [];
      for (const rc of rcs) {
        if (!orderReceipts.some((existing) => existing.id === rc.id)) {
          orderReceipts.push(rc);
        }
      }
    }

    const latest = orderReceipts.find((r) => r.id === p.latestReceiptId);

    // Compute session status and track expired sessions for batch update
    let sessionStatus = session?.status ?? null;
    if (session && session.status === 'ACTIVE') {
      const isExpired =
        (session.expiresAt && session.expiresAt <= now) ||
        (p.planSnapshot.durationUnit === 'DAYS' &&
          (session.daysUsed ?? 0) >= p.planSnapshot.durationValue);
      if (isExpired) {
        sessionStatus = 'EXPIRED';
        expiredSessionsToUpdate.push(session.id);
      }
    }

    // Duplicate check for latest receipt
    let hasDuplicateReceipt = false;
    let latestReceiptMeta = null;
    if (latest) {
      const dups = (duplicatesMap.get(latest.checksum) ?? []).filter(
        (d) =>
          d.receiptId !== latest.id &&
          (d.userId !== p.userId || d.paymentReference !== p.paymentReference),
      );
      hasDuplicateReceipt = dups.length > 0;
      const receiptReviewer = latest.reviewedBy ? usersMap.get(latest.reviewedBy) : null;
      latestReceiptMeta = {
        id: latest.id,
        version: latest.version,
        originalFilename: latest.originalFilename,
        contentType: latest.detectedContentType,
        sizeBytes: latest.sizeBytes,
        uploadedAt: latest.uploadedAt.toISOString(),
        purgedAt: latest.purgedAt?.toISOString() ?? null,
        checksum: latest.checksum,
        duplicateOf: dups.map((d) => ({ purchaseId: d.purchaseId, receiptId: d.receiptId })),
        review: latest.reviewOutcome
          ? {
              outcome: latest.reviewOutcome,
              reason: latest.reviewReason,
              reviewedBy: receiptReviewer ? userRef(receiptReviewer) : null,
              reviewedAt: latest.reviewedAt?.toISOString() ?? null,
            }
          : null,
      };
    }

    const sale = deskSaleByPurchase.get(p.id);
    const amount = rows.reduce((sum, row) => sum + row.expectedAmountKobo, 0);

    const item = AdminPurchase.parse({
      id: p.id,
      status: p.status,
      plan: {
        ...p.planSnapshot,
        title:
          rows.length === 1
            ? p.planSnapshot.title
            : rows.map((row) => row.planSnapshot.title).join(', '),
      },
      expectedAmountKobo: amount,
      currency: p.currency,
      paymentInstructions: { ...p.paymentInstructionSnapshot, amountKobo: amount },
      paymentReference: p.paymentReference,
      latestReceipt: latestReceiptMeta,
      submittedAt: p.submittedAt?.toISOString() ?? null,
      reviewedAt: p.reviewedAt?.toISOString() ?? null,
      rejectionReason: p.reviewReason,
      usageSessionId: session?.id ?? null,
      sessionStatus,
      createdAt: p.createdAt.toISOString(),
      canUploadReceipt: RECEIPT_OPEN_STATUSES.includes(p.status),
      customer: customer ? userRef(customer) : { id: p.userId, name: null, email: '', phone: null },
      hasDuplicateReceipt,
      deskSale: sale
        ? {
            ...sale.sale,
            soldBy: userRef(sale.seller),
            soldAt: sale.sale.createdAt.toISOString(),
          }
        : null,
    });
    items.push(item);
  }

  // Lazily update expired sessions in batch
  if (expiredSessionsToUpdate.length > 0) {
    await db
      .update(usageSessions)
      .set({ status: 'EXPIRED' })
      .where(inArray(usageSessions.id, expiredSessionsToUpdate));
  }

  return { items, nextCursor: page.nextCursor };
}
