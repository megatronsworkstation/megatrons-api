import { and, eq, gt, ilike, isNull, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import type { Executor } from '../../db/client.js';
import { checkIns, usageSessions, users } from '../../db/schema/index.js';
import { dateFilter, literalSearch } from '../../lib/list-filters.js';
import { businessDate } from '../../lib/time.js';
import { timestampPage, timestampValue } from '../../lib/timestamp-page.js';
import { adminSessionView, checkInView, effectiveStatus, userRef } from './model.js';
import type { AdminListPastSessionsQuery, TodayCheckInsQuery } from './schemas.js';

export async function listAdminSessions(db: Executor, adminId: string, query: z.output<typeof AdminListPastSessionsQuery>,
  audience: 'active' | 'past', now = new Date()) {
  const { cursor: _cursor, limit: _limit, ...filters } = query;
  const paging = timestampPage({ column: usageSessions.startedAt, idColumn: usageSessions.id,
    order: query.order, cursor: query.cursor, scope: { operation: audience === 'active' ? 'listActiveSessions' : 'listPastSessions', adminId, ...filters } });
  const expired = or(eq(usageSessions.status, 'EXPIRED'), and(eq(usageSessions.status, 'ACTIVE'), lte(usageSessions.expiresAt, now)));
  const state = audience === 'active'
    ? and(eq(usageSessions.status, 'ACTIVE'), or(isNull(usageSessions.expiresAt), gt(usageSessions.expiresAt, now)))
    : query.status === 'EXPIRED' ? expired : query.status === 'TERMINATED' ? eq(usageSessions.status, 'TERMINATED')
      : or(expired, eq(usageSessions.status, 'TERMINATED'));
  const search = literalSearch(query.search);
  const rows = await db.select({ session: usageSessions, customer: users, today: checkIns, sortValue: timestampValue(usageSessions.startedAt) })
    .from(usageSessions).innerJoin(users, eq(users.id, usageSessions.userId))
    .leftJoin(checkIns, and(eq(checkIns.usageSessionId, usageSessions.id), eq(checkIns.businessDate, businessDate(now))))
    .where(and(state, paging.where,
      query.userId ? eq(usageSessions.userId, query.userId) : undefined,
      query.planId ? sql`${usageSessions.planSnapshot}->>'planId' = ${query.planId}` : undefined,
      search ? or(ilike(users.name, search), ilike(users.email, search), ilike(users.phone, search),
        ilike(sql`${usageSessions.planSnapshot}->>'title'`, search)) : undefined,
      dateFilter(usageSessions.startedAt, query.startedFrom, query.startedTo)))
    .orderBy(...paging.orderBy).limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return { items: items.map((row) => adminSessionView(row.session, row.customer, row.today, now)),
    nextCursor: rows.length > query.limit && last ? paging.cursor(last.session.id, last.sortValue) : null };
}

export async function listTodayCheckIns(db: Executor, adminId: string, query: z.output<typeof TodayCheckInsQuery>, now = new Date()) {
  const date = query.date ?? businessDate(now);
  const paging = timestampPage({ column: checkIns.checkedInAt, idColumn: checkIns.id, order: query.order, cursor: query.cursor,
    scope: { operation: 'listTodayCheckIns', adminId, date, userId: query.userId ?? null, planId: query.planId ?? null, order: query.order } });
  const staff = alias(users, 'attendance_staff');
  const rows = await db.select({ arrival: checkIns, session: usageSessions, customer: users, staff, sortValue: timestampValue(checkIns.checkedInAt) })
    .from(checkIns).innerJoin(usageSessions, eq(usageSessions.id, checkIns.usageSessionId))
    .innerJoin(users, eq(users.id, usageSessions.userId)).innerJoin(staff, eq(staff.id, checkIns.checkedInBy))
    .where(and(eq(checkIns.businessDate, date), paging.where,
      query.userId ? eq(usageSessions.userId, query.userId) : undefined,
      query.planId ? sql`${usageSessions.planSnapshot}->>'planId' = ${query.planId}` : undefined))
    .orderBy(...paging.orderBy).limit(query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return { items: items.map((row) => ({ ...checkInView(row.arrival), customer: userRef(row.customer),
    plan: row.session.planSnapshot, sessionStatus: effectiveStatus(row.session, now), checkedInBy: userRef(row.staff) })),
    nextCursor: rows.length > query.limit && last ? paging.cursor(last.arrival.id, last.sortValue) : null };
}
