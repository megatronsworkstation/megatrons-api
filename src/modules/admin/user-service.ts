import { and, eq, gt, gte, inArray, lt, or, ilike, sql } from 'drizzle-orm';
import { env } from '../../config/env.js';
import { getDb, type Executor } from '../../db/client.js';
import { authAccounts, checkIns, pendingEmailChanges, purchaseSessions, usageSessions, users } from '../../db/schema/index.js';
import { AppError, uniqueViolation } from '../../lib/errors.js';
import { recordAdminAction } from '../../lib/audit.js';
import { normalizeEmail } from '../../lib/normalize.js';
import { encrypt, keyedHash, randomToken } from '../../lib/crypto.js';
import { businessDateRange } from '../../lib/time.js';
import { keyset, toPage } from '../../lib/pagination.js';
import { revokeAllAuthSessions } from '../auth/session.js';
import { enqueue } from '../notifications/service.js';
import { emitAdminEvent } from '../../lib/events.js';
import { AdminUser } from './users.js';
import type { HandlerContext } from '../../http/route.js';

type Context = HandlerContext<any, any, any>;

function toIso(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  return null;
}
export async function getAdminUser(id: string, db: Executor = getDb()) {
  const [u] = await db.select().from(users).where(eq(users.id, id));
  if (!u) throw new AppError('NOT_FOUND', 'Customer not found.');
  const [active] = await db
    .select()
    .from(usageSessions)
    .where(
      and(
        eq(usageSessions.userId, id),
        eq(usageSessions.status, 'ACTIVE'),
        or(sql`${usageSessions.expiresAt} is null`, gt(usageSessions.expiresAt, new Date())),
      ),
    );
  const [pending] = await db
    .select()
    .from(pendingEmailChanges)
    .where(and(eq(pendingEmailChanges.userId, id), gt(pendingEmailChanges.expiresAt, new Date())));
  const [sessRes] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(usageSessions)
    .where(eq(usageSessions.userId, id));

  const [spendRes] = await db
    .select({
      total: sql<number>`coalesce(sum(coalesce(${purchaseSessions.verifiedAmountKobo}, ${purchaseSessions.expectedAmountKobo})), 0)::bigint`,
    })
    .from(purchaseSessions)
    .where(and(eq(purchaseSessions.userId, id), eq(purchaseSessions.status, 'VERIFIED')));

  const [visitRes] = await db
    .select({
      lastVisit: sql<Date | null>`greatest(max(${checkIns.checkedInAt}), max(${usageSessions.startedAt}))`,
    })
    .from(usageSessions)
    .leftJoin(checkIns, eq(checkIns.usageSessionId, usageSessions.id))
    .where(eq(usageSessions.userId, id));

  return AdminUser.parse({
    ...u,
    role: u.type,
    emailVerifiedAt: u.emailVerifiedAt?.toISOString() ?? null,
    suspendedAt: u.suspendedAt?.toISOString() ?? null,
    deactivatedAt: u.deactivatedAt?.toISOString() ?? null,
    lastPurchaseAt: u.lastPurchaseAt?.toISOString() ?? null,
    lastVerifiedPurchaseAt: u.lastVerifiedPurchaseAt?.toISOString() ?? null,
    hasActiveSession: !!active,
    pendingEmailChange: pending?.email ?? null,
    sessionsCount: sessRes?.count ?? 0,
    totalSpendKobo: Number(spendRes?.total ?? 0),
    lastVisitAt: toIso(visitRes?.lastVisit),
    createdAt: u.createdAt.toISOString(),
  });
}
export async function listUsers(query: any) {
  const joined = businessDateRange(query.joinedFrom, query.joinedTo),
    purchased = businessDateRange(query.lastPurchaseFrom, query.lastPurchaseTo);
  const column =
    query.sort === 'name'
      ? sql<string>`coalesce(${users.name},'')`
      : query.sort === 'lastPurchaseAt'
        ? sql<Date>`date_trunc('milliseconds',coalesce(${users.lastPurchaseAt},'1970-01-01'::timestamptz))`
        : users.createdAt;
  const paging = keyset({
    sortColumn: column,
    idColumn: users.id,
    dir: query.order,
    cursor: query.cursor,
    parse: (v) => (query.sort === 'name' ? String(v) : new Date(String(v))),
  });
  const rows = await getDb()
    .select()
    .from(users)
    .where(
      and(
        paging.where,
        query.status ? eq(users.status, query.status) : undefined,
        query.role ? eq(users.type, query.role) : undefined,
        query.search
          ? or(
              ilike(users.name, `%${query.search}%`),
              ilike(users.email, `%${query.search}%`),
              ilike(users.phone, `%${query.search}%`),
              /^0\d+$/.test(query.search.replace(/\s+/g, ''))
                ? ilike(users.phone, `%${query.search.replace(/\s+/g, '').slice(1)}%`)
                : undefined,
            )
          : undefined,
        joined.gte ? gte(users.createdAt, joined.gte) : undefined,
        joined.lt ? lt(users.createdAt, joined.lt) : undefined,
        purchased.gte ? gte(users.lastPurchaseAt, purchased.gte) : undefined,
        purchased.lt ? lt(users.lastPurchaseAt, purchased.lt) : undefined,
      ),
    )
    .orderBy(...paging.orderBy)
    .limit(query.limit + 1);
  const page = toPage(rows, query.limit, (u) =>
    query.sort === 'name'
      ? (u.name ?? '')
      : query.sort === 'lastPurchaseAt'
        ? (u.lastPurchaseAt ?? new Date(0))
        : u.createdAt,
  );
  const userIds = page.items.map((u) => u.id);
  if (userIds.length === 0) {
    return { items: [], nextCursor: null };
  }

  const db = getDb();
  const [activeRows, pendingRows, sessionCountRows, spendRows, visitRows] = await Promise.all([
    db
      .select({ userId: usageSessions.userId })
      .from(usageSessions)
      .where(
        and(
          inArray(usageSessions.userId, userIds),
          eq(usageSessions.status, 'ACTIVE'),
          or(sql`${usageSessions.expiresAt} is null`, gt(usageSessions.expiresAt, new Date())),
        ),
      ),
    db
      .select({ userId: pendingEmailChanges.userId, email: pendingEmailChanges.email })
      .from(pendingEmailChanges)
      .where(
        and(
          inArray(pendingEmailChanges.userId, userIds),
          gt(pendingEmailChanges.expiresAt, new Date()),
        ),
      ),
    db
      .select({
        userId: usageSessions.userId,
        count: sql<number>`count(*)::int`,
      })
      .from(usageSessions)
      .where(inArray(usageSessions.userId, userIds))
      .groupBy(usageSessions.userId),
    db
      .select({
        userId: purchaseSessions.userId,
        total: sql<number>`coalesce(sum(coalesce(${purchaseSessions.verifiedAmountKobo}, ${purchaseSessions.expectedAmountKobo})), 0)::bigint`,
      })
      .from(purchaseSessions)
      .where(
        and(
          inArray(purchaseSessions.userId, userIds),
          eq(purchaseSessions.status, 'VERIFIED'),
        ),
      )
      .groupBy(purchaseSessions.userId),
    db
      .select({
        userId: usageSessions.userId,
        lastVisit: sql<Date | null>`greatest(max(${checkIns.checkedInAt}), max(${usageSessions.startedAt}))`,
      })
      .from(usageSessions)
      .leftJoin(checkIns, eq(checkIns.usageSessionId, usageSessions.id))
      .where(inArray(usageSessions.userId, userIds))
      .groupBy(usageSessions.userId),
  ]);

  const activeUserSet = new Set(activeRows.map((r) => r.userId));
  const pendingEmailMap = new Map(pendingRows.map((r) => [r.userId, r.email]));
  const sessionCountMap = new Map(sessionCountRows.map((r) => [r.userId, r.count]));
  const spendMap = new Map(spendRows.map((r) => [r.userId, Number(r.total)]));
  const visitMap = new Map(visitRows.map((r) => [r.userId, r.lastVisit]));

  const items = page.items.map((u) => {
    return AdminUser.parse({
      ...u,
      role: u.type,
      emailVerifiedAt: u.emailVerifiedAt?.toISOString() ?? null,
      suspendedAt: u.suspendedAt?.toISOString() ?? null,
      deactivatedAt: u.deactivatedAt?.toISOString() ?? null,
      lastPurchaseAt: u.lastPurchaseAt?.toISOString() ?? null,
      lastVerifiedPurchaseAt: u.lastVerifiedPurchaseAt?.toISOString() ?? null,
      hasActiveSession: activeUserSet.has(u.id),
      pendingEmailChange: pendingEmailMap.get(u.id) ?? null,
      sessionsCount: sessionCountMap.get(u.id) ?? 0,
      totalSpendKobo: spendMap.get(u.id) ?? 0,
      lastVisitAt: toIso(visitMap.get(u.id)),
      createdAt: u.createdAt.toISOString(),
    });
  });

  return {
    items,
    nextCursor: page.nextCursor,
  };
}
export async function createCustomer(ctx: Context) {
  return getDb().transaction(async (tx) => {
    const email = normalizeEmail(ctx.body.email);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`email:${email}`},0))`);
    const [pending] = await tx
      .select()
      .from(pendingEmailChanges)
      .where(
        and(
          eq(pendingEmailChanges.emailNormalized, email),
          gt(pendingEmailChanges.expiresAt, new Date()),
        ),
      );
    if (pending) throw new AppError('INVALID_STATE', 'An email change reserves this address.');
    const [u] = await tx
      .insert(users)
      .values({
        name: ctx.body.name,
        email: ctx.body.email,
        emailNormalized: email,
        phone: ctx.body.phone ?? null,
        type: 'USER',
      })
      .onConflictDoNothing({ target: users.emailNormalized })
      .returning();
    if (!u) throw new AppError('INVALID_STATE', 'An account already uses this email.');
    await recordAdminAction(tx, {
      adminId: ctx.auth!.user.id,
      requestId: ctx.requestId,
      action: 'USER_CREATED',
      targetType: 'user',
      targetId: u.id,
    });
    if (ctx.body.sendInvitation)
      await enqueue(tx, 'ACCOUNT_INVITATION', u.id, u.email, `invitation:${u.id}`);
    return getAdminUser(u.id, tx);
  });
}
export async function updateCustomer(ctx: Context) {
  try {
    return await getDb().transaction(async (tx) => {
      const [u] = await tx.select().from(users).where(eq(users.id, ctx.params.id)).for('update');
      if (!u) throw new AppError('NOT_FOUND', 'Customer not found.');
      if (u.type !== 'USER')
        throw new AppError('FORBIDDEN', 'Admin identities use restricted provisioning.');
      if (ctx.body.email && normalizeEmail(ctx.body.email) !== u.emailNormalized) {
        const email = normalizeEmail(ctx.body.email);
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`email:${email}`},0))`,
        );
        const [taken] = await tx.select().from(users).where(eq(users.emailNormalized, email));
        if (taken) throw new AppError('INVALID_STATE', 'An account already uses this email.');
        const token = randomToken(),
          hash = keyedHash('email-change', token);
        await tx
          .insert(pendingEmailChanges)
          .values({
            userId: u.id,
            email: ctx.body.email,
            emailNormalized: email,
            tokenHash: hash,
            expiresAt: new Date(Date.now() + 30 * 60_000),
          })
          .onConflictDoUpdate({
            target: pendingEmailChanges.userId,
            set: {
              email: ctx.body.email,
              emailNormalized: email,
              tokenHash: hash,
              expiresAt: new Date(Date.now() + 30 * 60_000),
            },
          });
        await enqueue(tx, 'EMAIL_CHANGE_CHALLENGE', u.id, ctx.body.email, `email-change:${hash}`, {
          tokenHash: hash,
          tokenEncrypted: encrypt(token),
        });
      }
      if (ctx.body.name !== undefined || ctx.body.phone !== undefined)
        await tx
          .update(users)
          .set({ name: ctx.body.name, phone: ctx.body.phone })
          .where(eq(users.id, u.id));
      await recordAdminAction(tx, {
        adminId: ctx.auth!.user.id,
        requestId: ctx.requestId,
        action: 'USER_UPDATED',
        targetType: 'user',
        targetId: u.id,
      });
      return getAdminUser(u.id, tx);
    });
  } catch (error) {
    if (uniqueViolation(error))
      throw new AppError('INVALID_STATE', 'An email change already reserves this address.');
    throw error;
  }
}
export async function changeStatus(ctx: Context, action: 'suspend' | 'reactivate' | 'deactivate') {
  return getDb().transaction(async (tx) => {
    const [u] = await tx.select().from(users).where(eq(users.id, ctx.params.id)).for('update');
    if (!u) throw new AppError('NOT_FOUND', 'Customer not found.');
    if (u.type !== 'USER')
      throw new AppError('FORBIDDEN', 'Admin identities use restricted provisioning.');
    const status =
      action === 'suspend' ? 'SUSPENDED' : action === 'reactivate' ? 'ACTIVE' : 'DEACTIVATED';
    if (u.status === status) return getAdminUser(u.id, tx);
    if (action === 'suspend' && u.status === 'DEACTIVATED')
      throw new AppError('INVALID_STATE', 'Reactivate the deactivated account first.');
    await tx
      .update(users)
      .set({
        status,
        ...(action === 'suspend'
          ? { suspendedAt: new Date(), suspensionReason: ctx.body.reason }
          : action === 'deactivate'
            ? { deactivatedAt: new Date(), deactivationReason: ctx.body.reason }
            : {
                suspendedAt: null,
                suspensionReason: null,
                deactivatedAt: null,
                deactivationReason: null,
              }),
      })
      .where(eq(users.id, u.id));
    if (action !== 'reactivate') {
      await revokeAllAuthSessions(tx, u.id);
      await tx.delete(pendingEmailChanges).where(eq(pendingEmailChanges.userId, u.id));
    }
    await recordAdminAction(tx, {
      adminId: ctx.auth!.user.id,
      requestId: ctx.requestId,
      action:
        action === 'suspend'
          ? 'USER_SUSPENDED'
          : action === 'reactivate'
            ? 'USER_REACTIVATED'
            : 'USER_DEACTIVATED',
      targetType: 'user',
      targetId: u.id,
      reason: ctx.body.reason,
    });
    await emitAdminEvent(tx, 'USER_STATUS_CHANGED', { userId: u.id, status });
    return getAdminUser(u.id, tx);
  });
}
/**
 * Make an existing account staff (ADMIN) or take that away. Staff cannot change their own role,
 * and BOOTSTRAP_ADMIN_EMAIL always stays staff (sign-in would restore it anyway).
 */
export async function changeRole(ctx: Context) {
  const role: 'ADMIN' | 'USER' = ctx.body.role;
  return getDb().transaction(async (tx) => {
    const [u] = await tx.select().from(users).where(eq(users.id, ctx.params.id)).for('update');
    if (!u) throw new AppError('NOT_FOUND', 'User not found.');
    if (u.id === ctx.auth!.user.id)
      throw new AppError('FORBIDDEN', 'Ask another staff member to change your role.');
    if (u.type === role) return getAdminUser(u.id, tx);
    if (
      role === 'USER' &&
      env.BOOTSTRAP_ADMIN_EMAIL &&
      u.emailNormalized === normalizeEmail(env.BOOTSTRAP_ADMIN_EMAIL)
    )
      throw new AppError('FORBIDDEN', 'BOOTSTRAP_ADMIN_EMAIL is always staff.');
    if (role === 'ADMIN' && u.status !== 'ACTIVE')
      throw new AppError('INVALID_STATE', 'Reactivate the account before making it staff.');
    await tx.update(users).set({ type: role }).where(eq(users.id, u.id));
    await recordAdminAction(tx, {
      adminId: ctx.auth!.user.id,
      requestId: ctx.requestId,
      action: role === 'ADMIN' ? 'USER_MADE_STAFF' : 'USER_STAFF_REMOVED',
      targetType: 'user',
      targetId: u.id,
      reason: ctx.body.reason,
      changes: { role: { from: u.type, to: role } },
    });
    await emitAdminEvent(tx, 'USER_ROLE_CHANGED', { userId: u.id, role });
    return getAdminUser(u.id, tx);
  });
}
export async function confirmEmailChange(token: string) {
  return getDb().transaction(async (tx) => {
    const [candidate] = await tx
      .select()
      .from(pendingEmailChanges)
      .where(eq(pendingEmailChanges.tokenHash, keyedHash('email-change', token)));
    if (!candidate)
      throw new AppError('AUTH_CHALLENGE_INVALID', 'Email change link is invalid or expired.');
    const [u] = await tx.select().from(users).where(eq(users.id, candidate.userId)).for('update');
    const [pending] = await tx
      .select()
      .from(pendingEmailChanges)
      .where(
        and(
          eq(pendingEmailChanges.userId, candidate.userId),
          eq(pendingEmailChanges.tokenHash, candidate.tokenHash),
        ),
      )
      .for('update');
    if (!pending || pending.expiresAt <= new Date() || u!.status !== 'ACTIVE')
      throw new AppError('AUTH_CHALLENGE_INVALID', 'Email change link is invalid or expired.');
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`email:${pending.emailNormalized}`},0))`,
    );
    const [taken] = await tx
      .select()
      .from(users)
      .where(eq(users.emailNormalized, pending.emailNormalized));
    if (taken) throw new AppError('INVALID_STATE', 'An account already uses this email.');
    await tx
      .update(users)
      .set({
        email: pending.email,
        emailNormalized: pending.emailNormalized,
        emailVerifiedAt: new Date(),
      })
      .where(eq(users.id, u!.id));
    await revokeAllAuthSessions(tx, u!.id);
    await tx.delete(authAccounts).where(eq(authAccounts.userId, u!.id));
    await tx.delete(pendingEmailChanges).where(eq(pendingEmailChanges.userId, u!.id));
    await enqueue(
      tx,
      'EMAIL_CHANGED_NOTICE',
      u!.id,
      u!.email,
      `email-changed:${pending.tokenHash}`,
    );
    return { accepted: true as const };
  });
}
