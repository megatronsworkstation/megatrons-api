import { and, eq, gt, ilike, isNull, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Executor } from '../../db/client.js';
import { authAccounts, customerInvitations, usageSessions, users } from '../../db/schema/index.js';
import { notFound } from '../../lib/errors.js';
import { dateFilter, literalSearch } from '../../lib/list-filters.js';
import { textPage, timestampPage, timestampValue } from '../../lib/timestamp-page.js';
import type { AdminUser, ListUsersQuery } from './users.js';

function selection(now: Date) {
  return { user: users, invitation: { id: customerInvitations.id, expiresAt: customerInvitations.expiresAt },
    active: sql<boolean>`exists(select 1 from ${usageSessions} where ${usageSessions.userId} = ${users.id}
      and ${usageSessions.status} = 'ACTIVE' and (${usageSessions.expiresAt} is null or ${usageSessions.expiresAt} > ${now}))`,
    linked: sql<boolean>`exists(select 1 from ${authAccounts} where ${authAccounts.userId} = ${users.id} and ${authAccounts.provider} = 'GOOGLE')` };
}
type Row = { user: typeof users.$inferSelect; invitation: { id: string; expiresAt: Date } | null; active: boolean; linked: boolean };
export function adminUserView(row: Row): z.output<typeof AdminUser> {
  const user = row.user;
  return { id: user.id, name: user.name, email: user.email, emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
    phone: user.phone, role: user.type, status: user.status, suspendedAt: user.suspendedAt?.toISOString() ?? null,
    suspensionReason: user.suspensionReason, deactivatedAt: user.deactivatedAt?.toISOString() ?? null,
    deactivationReason: user.deactivationReason, lastPurchaseAt: user.lastPurchaseAt?.toISOString() ?? null,
    lastVerifiedPurchaseAt: user.lastVerifiedPurchaseAt?.toISOString() ?? null,
    hasActiveSession: row.active, googleLinked: row.linked, pendingEmailChange: null,
    invitation: row.invitation ? { id: row.invitation.id, expiresAt: row.invitation.expiresAt.toISOString() } : null,
    createdAt: user.createdAt.toISOString() };
}
const invitationJoin = () => and(eq(customerInvitations.userId, users.id), isNull(customerInvitations.claimedAt), isNull(customerInvitations.revokedAt));

export async function getAdminUser(db: Executor, id: string, now = new Date()) {
  const [row] = await db.select(selection(now)).from(users).leftJoin(customerInvitations, invitationJoin()).where(eq(users.id, id));
  if (!row) throw notFound('Customer');
  return adminUserView(row);
}

export async function listAdminUsers(db: Executor, adminId: string, query: z.output<typeof ListUsersQuery>, now = new Date()) {
  const { cursor: _cursor, limit: _limit, ...filters } = query;
  const column = query.sort === 'name' ? users.name : users[query.sort];
  const options = { column, idColumn: users.id, order: query.order, cursor: query.cursor,
    nullable: query.sort !== 'createdAt', scope: { operation: 'listUsers', adminId, ...filters } };
  const paging = query.sort === 'name' ? textPage(options) : timestampPage(options);
  const search = literalSearch(query.search);
  const rows = await db.select({ ...selection(now), sortValue: query.sort === 'name' ? users.name : timestampValue(column) })
    .from(users).leftJoin(customerInvitations, invitationJoin()).where(and(paging.where,
      query.status ? eq(users.status, query.status) : undefined, query.role ? eq(users.type, query.role) : undefined,
      search ? or(ilike(users.name, search), ilike(users.email, search), ilike(users.phone, search)) : undefined,
      dateFilter(users.createdAt, query.joinedFrom, query.joinedTo), dateFilter(users.lastPurchaseAt, query.lastPurchaseFrom, query.lastPurchaseTo)))
    .orderBy(...paging.orderBy).limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return { items: items.map(adminUserView), nextCursor: rows.length > query.limit && last ? paging.cursor(last.user.id, last.sortValue) : null };
}
