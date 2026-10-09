import { asc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { Db, Executor, Tx } from '../../db/client.js';
import { plans, planTypes } from '../../db/schema/catalog.js';
import { recordAdminAction } from '../../lib/audit.js';
import { AppError, notFound, uniqueViolation } from '../../lib/errors.js';
import { cleanText, normalizeText } from '../../lib/normalize.js';
import { emitAdminEvent } from '../admin/events.js';
import { adminPlan, planType, TYPE_STYLE, type PlanRow } from './model.js';
import { AddPlanBody, type UpdatePlanBody } from './schemas.js';

interface Actor {
  adminId: string;
  requestId: string;
}
type PlanAction = 'PLAN_CREATED' | 'PLAN_UPDATED' | 'PLAN_ARCHIVED' | 'PLAN_RESTORED';
type Input = z.output<typeof AddPlanBody>;
type Patch = z.output<typeof UpdatePlanBody>;

/** Creation and merged updates share all duration and title rules. */
function validatePlan(input: unknown): Input {
  const result = AddPlanBody.safeParse(input);
  if (!result.success) {
    const fields: Record<string, string[]> = {};
    for (const issue of result.error.issues) {
      const key = ['body', ...issue.path.map(String)].join('.');
      (fields[key] ??= []).push(issue.message);
    }
    throw new AppError('VALIDATION_ERROR', 'Some plan fields are invalid.', fields);
  }
  return result.data;
}

function currentInput(plan: PlanRow) {
  return {
    title: plan.title,
    type: plan.tier,
    priceKobo: plan.priceKobo,
    durationValue: plan.durationValue,
    durationUnit: plan.durationUnit,
    dayCountingMode: plan.dayCountingMode,
  };
}

async function perksFor(db: Executor, tier: PlanRow['tier']): Promise<string> {
  const [type] = await db.select({ perks: planTypes.perks }).from(planTypes)
    .where(eq(planTypes.name, tier));
  return type?.perks ?? '';
}

async function lockedPlan(tx: Tx, id: string): Promise<PlanRow> {
  const [plan] = await tx.select().from(plans).where(eq(plans.id, id)).for('update');
  if (!plan) throw notFound('Plan');
  return plan;
}

async function catalogWrite<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (uniqueViolation(error) === 'plans_active_title_uq') {
      throw new AppError('DUPLICATE_PLAN_TITLE', 'An active plan already has this title.', {
        'body.title': ['Choose a different title or archive the active plan.'],
      });
    }
    throw error;
  }
}

async function auditPlan(tx: Tx, actor: Actor, action: PlanAction, before: PlanRow | null, after: PlanRow) {
  const values = (plan: PlanRow) => ({
    ...currentInput(plan),
    icon: plan.icon,
    color: plan.color,
    status: plan.status,
    archivedAt: plan.archivedAt?.toISOString() ?? null,
  });
  await recordAdminAction(tx, {
    ...actor,
    action,
    targetType: 'plan',
    targetId: after.id,
    changes: {
      before: before ? values(before) : null,
      after: values(after),
    },
  });
  await emitAdminEvent(tx, action, { planId: after.id, title: after.title, status: after.status });
}

export async function getPlan(db: Executor, id: string) {
  const [row] = await db.select({ plan: plans, perks: planTypes.perks }).from(plans)
    .leftJoin(planTypes, eq(planTypes.name, plans.tier)).where(eq(plans.id, id));
  if (!row) throw notFound('Plan');
  return adminPlan(row.plan, row.perks ?? '');
}

export async function addPlan(db: Db, body: Input, actor: Actor) {
  const input = validatePlan({ ...body, title: cleanText(body.title) });
  return catalogWrite(() => db.transaction(async (tx) => {
    const [created] = await tx.insert(plans).values({
      title: input.title,
      normalizedTitle: normalizeText(input.title),
      tier: input.type,
      ...TYPE_STYLE[input.type],
      priceKobo: input.priceKobo,
      durationValue: input.durationValue,
      durationUnit: input.durationUnit,
      dayCountingMode: input.dayCountingMode ?? null,
    }).returning();
    await auditPlan(tx, actor, 'PLAN_CREATED', null, created!);
    return adminPlan(created!, await perksFor(tx, created!.tier));
  }));
}

export async function updatePlan(db: Db, id: string, body: Patch, actor: Actor) {
  return catalogWrite(() => db.transaction(async (tx) => {
    const before = await lockedPlan(tx, id);
    const input = validatePlan({
      ...currentInput(before),
      ...body,
      title: cleanText(body.title ?? before.title),
    });
    const [updated] = await tx.update(plans).set({
      title: input.title,
      normalizedTitle: normalizeText(input.title),
      tier: input.type,
      // Preserve existing presentation unless the type itself changes.
      ...(input.type !== before.tier ? TYPE_STYLE[input.type] : {}),
      priceKobo: input.priceKobo,
      durationValue: input.durationValue,
      durationUnit: input.durationUnit,
      dayCountingMode: input.dayCountingMode ?? null,
    }).where(eq(plans.id, id)).returning();
    await auditPlan(tx, actor, 'PLAN_UPDATED', before, updated!);
    return adminPlan(updated!, await perksFor(tx, updated!.tier));
  }));
}

export async function setPlanStatus(db: Db, id: string, status: PlanRow['status'], actor: Actor) {
  return catalogWrite(() => db.transaction(async (tx) => {
    const before = await lockedPlan(tx, id);
    if (before.status === status) return adminPlan(before, await perksFor(tx, before.tier));
    if (status === 'ACTIVE') validatePlan(currentInput(before));
    const [updated] = await tx.update(plans).set({
      status,
      archivedAt: status === 'ARCHIVED' ? new Date() : null,
    }).where(eq(plans.id, id)).returning();
    await auditPlan(tx, actor, status === 'ARCHIVED' ? 'PLAN_ARCHIVED' : 'PLAN_RESTORED', before, updated!);
    return adminPlan(updated!, await perksFor(tx, updated!.tier));
  }));
}

export async function listTypes(db: Executor) {
  // The enum has four entries; this is the complete configuration set.
  const types = await db.select().from(planTypes).orderBy(asc(planTypes.name));
  return { items: types.map(planType), nextCursor: null };
}

export async function updateType(db: Db, id: string, perks: string, actor: Actor) {
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(planTypes).where(eq(planTypes.id, id)).for('update');
    if (!before) throw notFound('Plan type');
    if (before.perks === perks) return planType(before);
    const [updated] = await tx.update(planTypes).set({ perks })
      .where(eq(planTypes.id, id)).returning();
    await recordAdminAction(tx, {
      ...actor,
      action: 'PLAN_TYPE_UPDATED',
      targetType: 'plan_type',
      targetId: id,
      changes: { before: { perks: before.perks }, after: { perks } },
    });
    await emitAdminEvent(tx, 'PLAN_TYPE_UPDATED', { planTypeId: id, name: before.name });
    return planType(updated!);
  });
}
