/**
 * Restricted setup process (§2.2): provisions the bootstrap admin from env.
 * `--sample` also adds example perks and plans for local development.
 * Safe to re-run.
 */
import { sql } from 'drizzle-orm';
import { env } from '../config/env.js';
import { normalizeEmail, normalizeText } from '../lib/normalize.js';
import { closeDb, getDb } from './client.js';
import { planPerks, perks, plans, users } from './schema/index.js';

const db = getDb();

async function seedAdmin() {
  if (!env.BOOTSTRAP_ADMIN_EMAIL) {
    console.log('BOOTSTRAP_ADMIN_EMAIL not set; skipping admin.');
    return;
  }
  const email = env.BOOTSTRAP_ADMIN_EMAIL;
  await db
    .insert(users)
    .values({
      email,
      emailNormalized: normalizeEmail(email),
      name: env.BOOTSTRAP_ADMIN_NAME ?? 'Admin',
      type: 'ADMIN',
    })
    .onConflictDoUpdate({ target: users.emailNormalized, set: { type: 'ADMIN' } });
  console.log(`Admin ready: ${email} (sign in with an email code).`);
}

async function seedSamples() {
  const samplePerks = [
    { key: 'FAST_INTERNET', label: 'Fast internet' },
    { key: 'POWER_BACKUP', label: 'Power backup' },
    { key: 'FREE_COFFEE', label: 'Free coffee' },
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
      title: '4 Hours',
      icon: 'clock',
      color: '#2563EB',
      priceKobo: 200_000,
      durationValue: 4,
      durationUnit: 'HOURS',
      dayCountingMode: null,
      perks: ['FAST_INTERNET'],
    },
    {
      title: 'Day Pass',
      icon: 'sun',
      color: '#F59E0B',
      priceKobo: 350_000,
      durationValue: 1,
      durationUnit: 'DAYS',
      dayCountingMode: null,
      perks: ['FAST_INTERNET', 'POWER_BACKUP'],
    },
    {
      title: 'Weekly (7 days)',
      icon: 'calendar-week',
      color: '#10B981',
      priceKobo: 2_000_000,
      durationValue: 7,
      durationUnit: 'DAYS',
      dayCountingMode: 'ATTENDANCE_DAYS',
      perks: ['FAST_INTERNET', 'POWER_BACKUP', 'FREE_COFFEE'],
    },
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
  console.log('Sample perks and plans ready.');
}

try {
  await seedAdmin();
  if (process.argv.includes('--sample')) await seedSamples();
} finally {
  await closeDb();
}
