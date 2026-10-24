import { sql } from 'drizzle-orm';
import { env } from './src/config/env.js';
import { normalizeText } from './src/lib/normalize.js';
import { closeDb, getDb } from './src/db/client.js';
import { planPerks, perks, plans } from './src/db/schema/index.js';

const db = getDb();

async function seedSamples() {
  const samplePerks = [
    { key: 'FAST_INTERNET', label: 'Starlink Internet' },
    { key: 'POWER_BACKUP', label: '24/7 Solar Power' },
    { key: 'FREE_COFFEE', label: 'Premium Coffee & Snacks' },
    { key: 'POWER_OUTLETS', label: 'Power Outlets' },
    { key: 'ERGONOMIC', label: 'Ergonomic Setup' },
    { key: 'VIP_LOUNGE', label: 'VIP Lounge Access' },
    { key: 'CALL_BOOTH', label: 'Private Call Booth' },
    { key: 'SUPPORT', label: 'Dedicated Support' },
    { key: 'MEETING_ROOM', label: 'Meeting Room Access' },
    { key: 'PROJECTOR', label: 'Projector & Screen' },
    { key: 'PA_SYSTEM', label: 'PA System' },
    { key: 'WHITEBOARD', label: 'Whiteboard' },
    { key: 'AC', label: 'Air Conditioning' },
  ];
  
  for (const p of samplePerks) {
    await db
      .insert(perks)
      .values({ ...p, normalizedLabel: normalizeText(p.label) })
      .onConflictDoNothing();
  }
  
  const perkRows = await db.select().from(perks);
  const perkId = (key: string) => perkRows.find((p) => p.key === key)!.id;

  const samplePlans = [
    {
      title: '1 Hour',
      icon: 'clock',
      color: '#2563EB',
      priceKobo: 100000,
      durationValue: 1,
      durationUnit: 'HOURS',
      dayCountingMode: null,
      perks: ['FAST_INTERNET', 'POWER_BACKUP', 'POWER_OUTLETS'],
    },
    {
      title: '4 Hours',
      icon: 'timer',
      color: '#2563EB',
      priceKobo: 300000,
      durationValue: 4,
      durationUnit: 'HOURS',
      dayCountingMode: null,
      perks: ['FAST_INTERNET', 'POWER_BACKUP', 'POWER_OUTLETS', 'ERGONOMIC'],
    },
    {
      title: 'Daily',
      icon: 'sun',
      color: '#F59E0B',
      priceKobo: 450000,
      durationValue: 1,
      durationUnit: 'DAYS',
      dayCountingMode: null,
      perks: ['FAST_INTERNET', 'POWER_BACKUP', 'POWER_OUTLETS', 'ERGONOMIC', 'FREE_COFFEE'],
    },
    {
      title: 'Weekly (7 days)',
      icon: 'calendar-range',
      color: '#10B981',
      priceKobo: 2250000,
      durationValue: 7,
      durationUnit: 'DAYS',
      dayCountingMode: 'ATTENDANCE_DAYS',
      perks: ['FAST_INTERNET', 'POWER_BACKUP', 'FREE_COFFEE', 'POWER_OUTLETS'],
    },
    {
      title: 'Monthly (30 days)',
      icon: 'calendar-days',
      color: '#10B981',
      priceKobo: 7500000,
      durationValue: 30,
      durationUnit: 'DAYS',
      dayCountingMode: 'ATTENDANCE_DAYS',
      perks: ['FAST_INTERNET', 'POWER_BACKUP', 'FREE_COFFEE', 'POWER_OUTLETS', 'SUPPORT'],
    },
    {
      title: 'VIP 4 Hours',
      icon: 'crown',
      color: '#8B5CF6',
      priceKobo: 600000,
      durationValue: 4,
      durationUnit: 'HOURS',
      dayCountingMode: null,
      perks: ['VIP_LOUNGE', 'FAST_INTERNET', 'POWER_BACKUP', 'FREE_COFFEE', 'POWER_OUTLETS', 'ERGONOMIC'],
    },
    {
      title: 'VIP Daily Unlimited',
      icon: 'gem',
      color: '#8B5CF6',
      priceKobo: 900000,
      durationValue: 1,
      durationUnit: 'DAYS',
      dayCountingMode: null,
      perks: ['VIP_LOUNGE', 'FAST_INTERNET', 'POWER_BACKUP', 'FREE_COFFEE', 'POWER_OUTLETS', 'ERGONOMIC', 'CALL_BOOTH'],
    },
    {
      title: 'VIP Weekly Sprint',
      icon: 'star',
      color: '#8B5CF6',
      priceKobo: 4500000,
      durationValue: 7,
      durationUnit: 'DAYS',
      dayCountingMode: 'ATTENDANCE_DAYS',
      perks: ['VIP_LOUNGE', 'FAST_INTERNET', 'POWER_BACKUP', 'FREE_COFFEE', 'POWER_OUTLETS', 'ERGONOMIC', 'CALL_BOOTH', 'SUPPORT'],
    },
    {
      title: 'VIP Monthly Resident',
      icon: 'sparkles',
      color: '#8B5CF6',
      priceKobo: 15000000,
      durationValue: 30,
      durationUnit: 'DAYS',
      dayCountingMode: 'ATTENDANCE_DAYS',
      perks: ['VIP_LOUNGE', 'FAST_INTERNET', 'POWER_BACKUP', 'FREE_COFFEE', 'POWER_OUTLETS', 'ERGONOMIC', 'CALL_BOOTH', 'SUPPORT', 'MEETING_ROOM'],
    },
    {
      title: '30-Capacity Conference Hall',
      icon: 'presentation',
      color: '#10B981',
      priceKobo: 5000000,
      durationValue: 1,
      durationUnit: 'DAYS',
      dayCountingMode: null,
      perks: ['PROJECTOR', 'PA_SYSTEM', 'WHITEBOARD', 'AC', 'FAST_INTERNET', 'FREE_COFFEE'],
    },
    {
      title: '50-Capacity Conference Hall',
      icon: 'users',
      color: '#10B981',
      priceKobo: 10000000,
      durationValue: 1,
      durationUnit: 'DAYS',
      dayCountingMode: null,
      perks: ['PROJECTOR', 'PA_SYSTEM', 'WHITEBOARD', 'AC', 'FAST_INTERNET', 'FREE_COFFEE'],
    }
  ] as const;

  for (const p of samplePlans) {
    const [plan] = await db
      .insert(plans)
      .values({
        title: p.title,
        normalizedTitle: normalizeText(p.title),
        icon: p.icon,
        color: p.color,
        priceKobo: p.priceKobo,
        durationValue: p.durationValue,
        durationUnit: p.durationUnit,
        dayCountingMode: p.dayCountingMode,
      })
      .onConflictDoNothing({ target: plans.normalizedTitle, where: sql`status = 'ACTIVE'` })
      .returning();
      
    if (!plan) continue;
    
    await db
      .insert(planPerks)
      .values(p.perks.map((key, position) => ({ planId: plan.id, perkId: perkId(key), position })));
  }
  console.log('Advanced sample plans seeded.');
}

try {
  await seedSamples();
} finally {
  await closeDb();
}
