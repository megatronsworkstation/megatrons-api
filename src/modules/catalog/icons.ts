/** Lucide icon names a plan can use. No two ACTIVE plans share one. */
export const PLAN_ICONS = [
  'clock',
  'timer',
  'hourglass',
  'sun',
  'sunrise',
  'sunset',
  'moon',
  'calendar',
  'calendar-days',
  'calendar-range',
  'calendar-check',
  'calendar-heart',
  'crown',
  'gem',
  'star',
  'sparkles',
  'rocket',
  'briefcase',
  'laptop',
  'monitor',
  'coffee',
  'users',
  'presentation',
  'door-open',
  'armchair',
  'lock',
  'key-round',
  'zap',
  'leaf',
  'building-2',
  'mic',
  'headphones',
] as const;
export type PlanIconName = (typeof PLAN_ICONS)[number];

export type PlanKind = 'hourly' | 'single-day' | 'multi-day' | 'vip' | 'conference' | 'addon';

/** Preferred icons per kind, first free one wins. Mirrored in migration 0012's backfill. */
export const ICONS_BY_KIND: Record<PlanKind, readonly PlanIconName[]> = {
  hourly: ['clock', 'timer', 'hourglass', 'zap', 'coffee'],
  'single-day': ['sun', 'sunrise', 'sunset', 'coffee'],
  'multi-day': ['calendar-days', 'calendar-range', 'calendar-check', 'calendar', 'calendar-heart'],
  vip: ['crown', 'gem', 'star', 'sparkles', 'rocket'],
  conference: ['presentation', 'users', 'mic', 'building-2', 'briefcase'],
  addon: ['lock', 'key-round', 'laptop', 'monitor', 'headphones', 'armchair'],
};

/** Names used before the set existed. */
export const LEGACY_ICONS: Record<string, PlanIconName> = {
  'calendar-week': 'calendar-range',
  'calendar-month': 'calendar-days',
  plus: 'key-round',
};

export function planKind(p: {
  tier: string;
  durationUnit: 'HOURS' | 'DAYS';
  durationValue: number;
}): PlanKind {
  if (p.tier === 'VIP') return 'vip';
  if (p.tier === 'CONFERENCE') return 'conference';
  if (p.tier === 'ADDON') return 'addon';
  if (p.durationUnit === 'HOURS') return 'hourly';
  return p.durationValue === 1 ? 'single-day' : 'multi-day';
}

export const isPlanIcon = (icon: string): icon is PlanIconName =>
  (PLAN_ICONS as readonly string[]).includes(icon);

/** A stored icon as one from the set: legacy names mapped, anything else the kind's first. */
export function knownIcon(icon: string, kind: PlanKind): PlanIconName {
  return isPlanIcon(icon) ? icon : (LEGACY_ICONS[icon] ?? ICONS_BY_KIND[kind][0]!);
}

/** First icon for the kind not in `taken`, then any free one in the set; null when all are used. */
export function freeIcon(kind: PlanKind, taken: Set<string>): PlanIconName | null {
  return (
    ICONS_BY_KIND[kind].find((i) => !taken.has(i)) ?? PLAN_ICONS.find((i) => !taken.has(i)) ?? null
  );
}
