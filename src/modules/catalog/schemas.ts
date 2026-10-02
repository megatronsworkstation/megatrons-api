import { z } from 'zod';
import {
  Currency,
  DayCountingMode,
  DurationUnit,
  Id,
  Kobo,
  PageQuery,
  PerkStatus,
  PlanStatus,
  Timestamp,
} from '../../http/schemas.js';

/** Supported plan icons (§9.2). The web app maps these to its icon set. */
export const PLAN_ICONS = [
  'clock',
  'hourglass',
  'sun',
  'calendar',
  'calendar-week',
  'calendar-month',
  'star',
  'zap',
  'coffee',
  'wifi',
  'briefcase',
  'rocket',
] as const;

export const PlanIcon = z.enum(PLAN_ICONS).meta({ id: 'PlanIcon' });
export const PlanColor = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, 'Expected #RRGGBB')
  .meta({ example: '#2563EB' });

export const PerkKey = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{1,49}$/, 'UPPER_SNAKE_CASE, 2–50 chars')
  .meta({ example: 'FAST_INTERNET' });
export const PerkLabel = z.string().trim().min(1).max(80).meta({ example: 'Fast internet' });

export const PerkRef = z.object({ key: z.string(), label: z.string() }).meta({ id: 'PerkRef' });

export const Perk = z
  .object({
    id: Id,
    key: z.string(),
    label: z.string(),
    status: PerkStatus,
    planCount: z.int().meta({ description: 'Plans currently using this perk' }),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: 'Perk' });

/** Customer/public view of a plan. */
export const Plan = z
  .object({
    id: Id,
    title: z.string(),
    icon: PlanIcon,
    color: z.string(),
    priceKobo: Kobo,
    currency: Currency,
    durationValue: z.int().positive(),
    durationUnit: DurationUnit,
    dayCountingMode: DayCountingMode.nullable(),
    perks: z.array(PerkRef),
    accessSummary: z.string().meta({
      example: '7 attendance days. Skipped days are not counted.',
      description: 'Plain-language duration rule for display',
    }),
  })
  .meta({ id: 'Plan' });

export const AdminPlan = Plan.extend({
  status: PlanStatus,
  archivedAt: Timestamp.nullable(),
  perks: z.array(PerkRef.extend({ id: Id })),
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
  icon: PlanIcon,
  color: PlanColor,
  priceKobo: Kobo,
  durationValue: z.int().positive().max(366),
  durationUnit: DurationUnit,
  dayCountingMode: z
    .literal('ATTENDANCE_DAYS')
    .optional()
    .meta({ description: 'Required for multi-day plans. v1 supports ATTENDANCE_DAYS only.' }),
  perkIds: z.array(Id).max(30).default([]),
  newPerks: z
    .array(z.object({ key: PerkKey, label: PerkLabel }))
    .max(30)
    .default([])
    .meta({
      description: 'Created in the same transaction; an exact existing match is reused (§9.2)',
    }),
});

const dayRule = (p: { durationUnit?: string; durationValue?: number; dayCountingMode?: string }) =>
  p.durationUnit !== 'DAYS' || (p.durationValue ?? 1) <= 1 || !!p.dayCountingMode;
const hourRule = (p: { durationUnit?: string; dayCountingMode?: string }) =>
  p.durationUnit !== 'HOURS' || !p.dayCountingMode;
const hourMax = (p: { durationUnit?: string; durationValue?: number }) =>
  p.durationUnit !== 'HOURS' || (p.durationValue ?? 0) <= 24;

export const AddPlanBody = PlanFields.refine(dayRule, {
  path: ['dayCountingMode'],
  message: 'Required for multi-day plans',
})
  .refine(hourRule, { path: ['dayCountingMode'], message: 'Not allowed for hourly plans' })
  .refine(hourMax, { path: ['durationValue'], message: 'Hourly plans must fit within one day' });

export const UpdatePlanBody = PlanFields.partial()
  .extend({
    perkIds: z
      .array(Id)
      .max(30)
      .optional()
      .meta({ description: 'Replaces the full perk list when provided' }),
    newPerks: PlanFields.shape.newPerks.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field')
  .meta({ description: 'Merged with the current plan, then validated like creation' });

export const ListPerksQuery = PageQuery.extend({
  search: z.string().trim().max(100).optional(),
  status: PerkStatus.optional(),
  order: z.enum(['asc', 'desc']).default('asc'),
});

export const AddPerkBody = z.object({ key: PerkKey, label: PerkLabel });
export const UpdatePerkBody = z.object({ label: PerkLabel });
