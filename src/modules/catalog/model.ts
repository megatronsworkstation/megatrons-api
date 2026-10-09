import type { z } from 'zod';
import type { plans, planTypes } from '../../db/schema/catalog.js';
import type { AdminPlan, Plan, PlanType } from './schemas.js';

export type PlanRow = typeof plans.$inferSelect;
export type TypeRow = typeof planTypes.$inferSelect;

export const TYPE_STYLE: Record<PlanRow['tier'], { icon: string; color: string }> = {
  BASIC: { icon: 'clock', color: '#10B981' },
  VIP: { icon: 'star', color: '#F59E0B' },
  CONFERENCE: { icon: 'users', color: '#3B82F6' },
  ADDON: { icon: 'plus', color: '#6B7280' },
};

function accessSummary(plan: PlanRow): string {
  if (plan.durationUnit === 'HOURS') {
    return `${plan.durationValue} ${plan.durationValue === 1 ? 'hour' : 'hours'}. Ends by closing time.`;
  }
  if (plan.durationValue === 1) return '1 attendance day. Access ends at closing time.';
  if (plan.dayCountingMode === 'ATTENDANCE_DAYS') {
    return `${plan.durationValue} attendance days. Skipped days are not counted.`;
  }
  return `${plan.durationValue} consecutive days.`;
}

export function publicPlan(plan: PlanRow, perks: string): z.output<typeof Plan> {
  return {
    id: plan.id,
    title: plan.title,
    type: plan.tier,
    icon: plan.icon,
    color: plan.color,
    priceKobo: plan.priceKobo,
    currency: 'NGN',
    durationValue: plan.durationValue,
    durationUnit: plan.durationUnit,
    dayCountingMode: plan.dayCountingMode,
    accessSummary: accessSummary(plan),
    perks,
  };
}

export function adminPlan(plan: PlanRow, perks: string): z.output<typeof AdminPlan> {
  return {
    ...publicPlan(plan, perks),
    status: plan.status,
    archivedAt: plan.archivedAt?.toISOString() ?? null,
    createdAt: plan.createdAt.toISOString(),
    updatedAt: plan.updatedAt.toISOString(),
  };
}

export function planType(type: TypeRow): z.output<typeof PlanType> {
  return {
    id: type.id,
    name: type.name,
    perks: type.perks,
    createdAt: type.createdAt.toISOString(),
    updatedAt: type.updatedAt.toISOString(),
  };
}
