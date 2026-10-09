import { z } from 'zod';
import { PLAN_TIERS } from '../../db/schema/enums.js';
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

export const PlanIcon = z.string().meta({ id: 'PlanIcon' });
const TypeName = z.enum(PLAN_TIERS);
const noNullCharacter = (value: string) => !value.includes('\0');
const nullCharacterMessage = 'Null characters are not allowed';
export const PlanColor = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, 'Expected #RRGGBB')
  .meta({ example: '#2563EB' });

export const PlanType = z
  .object({
    id: Id,
    name: TypeName,
    perks: z.string(),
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
    type: TypeName,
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
  cursor: z.string().min(1).max(2048).optional().meta({
    description: 'Opaque cursor from the same catalog filters and ordering',
  }),
  search: z.string().trim().max(100).refine(noNullCharacter, nullCharacterMessage).optional(),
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
  title: z.string().trim().min(2).max(80).refine(noNullCharacter, nullCharacterMessage),
  type: TypeName,
  priceKobo: Kobo,
  durationValue: z.int().positive().max(366),
  durationUnit: DurationUnit,
  dayCountingMode: z
    .literal('ATTENDANCE_DAYS')
    .nullable()
    .optional()
    .meta({ description: 'Required for multi-day plans; use null to clear it for hourly plans. v1 supports ATTENDANCE_DAYS only.' }),
});

const dayRule = (p: { durationUnit?: string; durationValue?: number; dayCountingMode?: string | null }) =>
  p.durationUnit !== 'DAYS' || (p.durationValue ?? 1) <= 1 || !!p.dayCountingMode;
const hourRule = (p: { durationUnit?: string; dayCountingMode?: string | null }) =>
  p.durationUnit !== 'HOURS' || !p.dayCountingMode;
const hourMax = (p: { durationUnit?: string; durationValue?: number }) =>
  p.durationUnit !== 'HOURS' || (p.durationValue ?? 0) <= 24;

export const AddPlanBody = PlanFields.extend({ type: TypeName.default('BASIC') }).refine(dayRule, {
  path: ['dayCountingMode'],
  message: 'Required for multi-day plans',
})
  .refine(hourRule, { path: ['dayCountingMode'], message: 'Not allowed for hourly plans' })
  .refine(hourMax, { path: ['durationValue'], message: 'Hourly plans must fit within one day' });

export const UpdatePlanBody = PlanFields.partial()
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field')
  .meta({ description: 'Merged with the locked current plan, then validated like creation. Omitted fields are preserved.' });

export const UpdateTypeBody = z.object({ perks: z.string().refine(noNullCharacter, nullCharacterMessage) });
