import { and, eq, ilike, ne, sql, type SQL } from 'drizzle-orm';
import { getDb, type Executor } from '../../db/client.js';
import { plans, planTypes } from '../../db/schema/index.js';
import { AppError, uniqueViolation } from '../../lib/errors.js';
import { normalizeText } from '../../lib/normalize.js';
import { keyset, toPage } from '../../lib/pagination.js';
import { AddPlanBody, AdminPlan } from './schemas.js';
import { freeIcon, knownIcon, planKind, type PlanIconName } from './icons.js';

/** Colour still follows the tier; icons are per plan (see icons.ts). */
const tierColor = {
  BASIC: '#10B981',
  VIP: '#F59E0B',
  CONFERENCE: '#3B82F6',
  ADDON: '#6B7280',
} as const;

/** Serializes icon choices, so two writes cannot take the same free icon. */
async function lockIcons(db: Executor) {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended('plan-icons', 0))`);
}

/** Icons held by ACTIVE plans (other than `exceptId`), with the plan holding each. */
async function activeIcons(db: Executor, exceptId?: string) {
  const rows = await db
    .select({ icon: plans.icon, title: plans.title })
    .from(plans)
    .where(and(eq(plans.status, 'ACTIVE'), exceptId ? ne(plans.id, exceptId) : undefined));
  return new Map(rows.map((r) => [r.icon, r.title]));
}

function iconFor(
  wanted: PlanIconName | undefined,
  kind: ReturnType<typeof planKind>,
  taken: Map<string, string>,
) {
  if (wanted) {
    const holder = taken.get(wanted);
    if (holder !== undefined)
      throw new AppError('VALIDATION_ERROR', 'Another active plan uses this icon.', {
        'body.icon': [`Already used by the active plan "${holder}".`],
      });
    return wanted;
  }
  const icon = freeIcon(kind, new Set(taken.keys()));
  if (!icon)
    throw new AppError('VALIDATION_ERROR', 'Every plan icon is in use. Archive a plan first.', {
      'body.icon': ['No free icon left for an active plan.'],
    });
  return icon;
}

export async function mapPlan(plan: typeof plans.$inferSelect, db: Executor = getDb()) {
  const [type] = await db.select().from(planTypes).where(eq(planTypes.name, plan.tier));
  return AdminPlan.parse({
    ...plan,
    icon: knownIcon(plan.icon, planKind(plan)),
    type: plan.tier,
    perks: type?.perks ?? '',
    accessSummary: `${plan.durationValue} ${plan.durationUnit.toLowerCase()}`,
    archivedAt: plan.archivedAt?.toISOString() ?? null,
    createdAt: plan.createdAt.toISOString(),
    updatedAt: plan.updatedAt.toISOString(),
  });
}

export async function listPlans(
  query: {
    search?: string;
    durationUnit?: 'HOURS' | 'DAYS';
    status?: 'ACTIVE' | 'ARCHIVED';
    sort: 'createdAt' | 'priceKobo' | 'title';
    order: 'asc' | 'desc';
    cursor?: string;
    limit: number;
  },
  admin = false,
) {
  const conditions: SQL[] = [];
  if (!admin) conditions.push(eq(plans.status, 'ACTIVE'));
  else if (query.status) conditions.push(eq(plans.status, query.status));
  if (query.search)
    conditions.push(ilike(plans.title, `%${query.search.replace(/[\\%_]/g, '\\$&')}%`));
  if (query.durationUnit) conditions.push(eq(plans.durationUnit, query.durationUnit));
  const paging = keyset({
    sortColumn: plans[query.sort],
    idColumn: plans.id,
    dir: query.order,
    cursor: query.cursor,
    parse: (value) => {
      if (query.sort === 'createdAt') {
        const date = new Date(String(value));
        if (!Number.isFinite(date.getTime()))
          throw new AppError('VALIDATION_ERROR', 'Invalid cursor.');
        return date;
      }
      if (query.sort === 'priceKobo') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value))
          throw new AppError('VALIDATION_ERROR', 'Invalid cursor.');
        return value;
      }
      if (typeof value !== 'string') throw new AppError('VALIDATION_ERROR', 'Invalid cursor.');
      return value;
    },
  });
  if (paging.where) conditions.push(paging.where);
  const rows = await getDb()
    .select()
    .from(plans)
    .where(and(...conditions))
    .orderBy(...paging.orderBy)
    .limit(query.limit + 1);
  const page = toPage(rows, query.limit, (row) => row[query.sort]);
  return {
    items: await Promise.all(page.items.map((plan) => mapPlan(plan))),
    nextCursor: page.nextCursor,
  };
}

async function change(write: () => Promise<(typeof plans.$inferSelect)[]>, db: Executor = getDb()) {
  let rows;
  try {
    rows = await write();
  } catch (error) {
    if (uniqueViolation(error) === 'plans_active_title_uq')
      throw new AppError('DUPLICATE_PLAN_TITLE', 'An active plan already has this title.');
    throw error;
  }
  if (!rows[0]) throw new AppError('NOT_FOUND', 'Plan not found.');
  return mapPlan(rows[0], db);
}

export async function createPlan(body: typeof AddPlanBody._output) {
  return getDb().transaction(async (tx) => {
    await lockIcons(tx);
    const icon = iconFor(body.icon, planKind({ ...body, tier: body.type }), await activeIcons(tx));
    return change(
      () =>
        tx
          .insert(plans)
          .values({
            ...body,
            normalizedTitle: normalizeText(body.title),
            tier: body.type,
            icon,
            color: tierColor[body.type],
            dayCountingMode: body.dayCountingMode ?? null,
          })
          .returning(),
      tx,
    );
  });
}

export async function updatePlan(id: string, patch: Record<string, unknown>) {
  // Lock before merging so two partial edits cannot validate against stale terms.
  return getDb().transaction(async (tx) => {
    const [plan] = await tx.select().from(plans).where(eq(plans.id, id)).for('update');
    if (!plan) throw new AppError('NOT_FOUND', 'Plan not found.');
    const parsed = AddPlanBody.safeParse({
      title: plan.title,
      type: plan.tier,
      priceKobo: plan.priceKobo,
      durationValue: plan.durationValue,
      durationUnit: plan.durationUnit,
      // ATTENDANCE_DAYS is the only mode. Editing an old CONSECUTIVE_DAYS plan moves it over.
      dayCountingMode: plan.dayCountingMode && 'ATTENDANCE_DAYS',
      ...patch,
    });
    if (!parsed.success)
      throw new AppError(
        'VALIDATION_ERROR',
        'Invalid plan terms.',
        Object.fromEntries(
          parsed.error.issues.map((i) => [`body.${i.path.join('.')}`, [i.message]]),
        ),
      );
    const { type, icon: wanted, ...body } = parsed.data;
    // Changing the type keeps the icon; only the colour follows the tier.
    let icon: string | undefined;
    if (wanted && wanted !== plan.icon) {
      await lockIcons(tx);
      icon =
        plan.status === 'ACTIVE'
          ? iconFor(wanted, planKind(plan), await activeIcons(tx, plan.id))
          : wanted;
    }
    return change(
      () =>
        tx
          .update(plans)
          .set({
            ...body,
            tier: type,
            normalizedTitle: normalizeText(body.title),
            ...(icon ? { icon } : {}),
            ...(patch.type ? { color: tierColor[type] } : {}),
            dayCountingMode: body.dayCountingMode ?? null,
          })
          .where(eq(plans.id, id))
          .returning(),
      tx,
    );
  });
}

export async function archivePlan(id: string, archived: boolean) {
  return getDb().transaction(async (tx) => {
    let icon: string | undefined;
    if (!archived) {
      // Restoring keeps the plan's icon unless an active plan took it meanwhile.
      await lockIcons(tx);
      const [plan] = await tx.select().from(plans).where(eq(plans.id, id)).for('update');
      if (!plan) throw new AppError('NOT_FOUND', 'Plan not found.');
      const taken = await activeIcons(tx, plan.id);
      const kind = planKind(plan);
      const current = knownIcon(plan.icon, kind);
      if (taken.has(current)) icon = iconFor(undefined, kind, taken);
      else if (current !== plan.icon) icon = current;
    }
    return change(
      () =>
        tx
          .update(plans)
          .set({
            status: archived ? 'ARCHIVED' : 'ACTIVE',
            archivedAt: archived ? new Date() : null,
            ...(icon ? { icon } : {}),
          })
          .where(eq(plans.id, id))
          .returning(),
      tx,
    );
  });
}
