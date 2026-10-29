import { z } from 'zod';
import {
  Currency,
  DayCountingMode,
  DurationUnit,
  Id,
  Kobo,
  PageQuery,
  PlanStatus,
  Timestamp,
} from '../../http/schemas.js';
import { PLAN_ICONS } from './icons.js';

export const PlanIcon = z.enum(PLAN_ICONS).meta({
  id: 'PlanIcon',
  description: 'Lucide icon name.',
});
export const PlanColor = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, 'Expected #RRGGBB')
  .meta({ example: '#2563EB' });

export const PlanType = z
  .object({
    id: Id,
    name: z.enum(['BASIC', 'VIP', 'CONFERENCE', 'ADDON']),
    perks: z.string(),
    icon: PlanIcon.default('clock'),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: 'PlanType' });

export const Plan = z
  .object({
    id: Id,
    title: z.string(),
    icon: PlanIcon,
    color: z.string(),
    type: z.enum(['BASIC', 'VIP', 'CONFERENCE', 'ADDON']),
    priceKobo: Kobo,
    currency: Currency,
    durationValue: z.int().positive(),
    durationUnit: DurationUnit,
    dayCountingMode: DayCountingMode.nullable(),
    perks: z.string(),
    accessSummary: z.string(),
  })
  .meta({ id: 'Plan' });

export const AdminPlan = Plan.extend({
  status: PlanStatus,
  archivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}).meta({ id: 'AdminPlan' });

export const ListPlansQuery = PageQuery.extend({
  search: z.string().trim().max(100).optional(),
  durationUnit: DurationUnit.optional(),
  sort: z.enum(['createdAt', 'priceKobo', 'title']).default('priceKobo'),
  order: z.enum(['asc', 'desc']).default('asc'),
});

export const AdminListPlansQuery = ListPlansQuery.extend({
  status: PlanStatus.optional().meta({ description: 'Omit for both' }),
  sort: z.enum(['createdAt', 'priceKobo', 'title']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
});

const PlanFields = z.object({
  title: z.string().trim().min(2).max(80),
  type: z.enum(['BASIC', 'VIP', 'CONFERENCE', 'ADDON']).default('BASIC'),
  priceKobo: Kobo,
  durationValue: z.int().positive().max(366),
  durationUnit: DurationUnit,
  icon: PlanIcon.optional().meta({
    description: 'Icon for the plan. If omitted, takes the icon of the plan type.',
  }),
  dayCountingMode: z.literal('ATTENDANCE_DAYS').nullable().optional().meta({
    description:
      'Required for multi-day plans. Passes count only the days the customer comes in, so ATTENDANCE_DAYS is the only value; CONSECUTIVE_DAYS is no longer accepted.',
  }),
});

const dayRule = (p: {
  durationUnit?: string;
  durationValue?: number;
  dayCountingMode?: string | null;
}) => p.durationUnit !== 'DAYS' || (p.durationValue ?? 1) <= 1 || !!p.dayCountingMode;
const hourRule = (p: { durationUnit?: string; dayCountingMode?: string | null }) =>
  p.durationUnit !== 'HOURS' || !p.dayCountingMode;
const hourMax = (p: { durationUnit?: string; durationValue?: number }) =>
  p.durationUnit !== 'HOURS' || (p.durationValue ?? 0) <= 24;

export const AddPlanBody = PlanFields.refine(dayRule, {
  path: ['dayCountingMode'],
  message: 'Required for multi-day plans',
})
  .refine(hourRule, { path: ['dayCountingMode'], message: 'Not allowed for hourly plans' })
  .refine(hourMax, { path: ['durationValue'], message: 'Hourly plans must fit within one day' });

export const UpdatePlanBody = PlanFields.omit({ type: true })
  .partial()
  .extend({ type: z.enum(['BASIC', 'VIP', 'CONFERENCE', 'ADDON']).optional() })
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field');

export const UpdateTypeBody = z
  .object({
    perks: z.string().optional(),
    icon: PlanIcon.optional(),
  })
  .refine((b) => b.perks !== undefined || b.icon !== undefined, 'Provide perks or icon');
