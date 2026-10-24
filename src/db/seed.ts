/**
 * Restricted setup process (§2.2): provisions the bootstrap admin from env.
 * `--sample` also adds example perks and plans for local development.
 * Safe to re-run.
 */
import { sql } from 'drizzle-orm';
import { env } from '../config/env.js';
import { normalizeEmail, normalizeText } from '../lib/normalize.js';
import { closeDb, getDb } from './client.js';
import { plans, planTypes, users } from './schema/index.js';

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
  console.log(`Admin ready: ${email} (sign in with Google using this email).`);
}

async function seedSamples() {
  await db.insert(planTypes).values([
    { name: 'BASIC', perks: 'Solar Power, Starlink Internet, Standard Workspace, Water' },
    { name: 'VIP', perks: 'Solar Power, Starlink Internet, Standard Workspace, Water, Private Space, VIP Refreshments, Private Table, Laptop Stand' },
    { name: 'CONFERENCE', perks: 'Adequate Seating, Projectors, Water Dispenser' },
    { name: 'ADDON', perks: '' }
  ]).onConflictDoNothing();

  const samplePlans = [
    { title: 'Basic 1 Hour', tier: 'BASIC', icon: 'clock', color: '#10B981', priceKobo: 100_000, durationValue: 1, durationUnit: 'HOURS', dayCountingMode: null },
    { title: 'Basic 4 Hours', tier: 'BASIC', icon: 'timer', color: '#10B981', priceKobo: 300_000, durationValue: 4, durationUnit: 'HOURS', dayCountingMode: null },
    { title: 'Basic Daily', tier: 'BASIC', icon: 'sun', color: '#10B981', priceKobo: 450_000, durationValue: 1, durationUnit: 'DAYS', dayCountingMode: null },
    { title: 'Basic Weekly', tier: 'BASIC', icon: 'calendar-range', color: '#10B981', priceKobo: 2_250_000, durationValue: 5, durationUnit: 'DAYS', dayCountingMode: 'ATTENDANCE_DAYS' },
    { title: 'Basic Monthly', tier: 'BASIC', icon: 'calendar-days', color: '#10B981', priceKobo: 7_500_000, durationValue: 20, durationUnit: 'DAYS', dayCountingMode: 'ATTENDANCE_DAYS' },

    { title: 'VIP 4 Hours', tier: 'VIP', icon: 'crown', color: '#F59E0B', priceKobo: 500_000, durationValue: 4, durationUnit: 'HOURS', dayCountingMode: null },
    { title: 'VIP Daily', tier: 'VIP', icon: 'gem', color: '#F59E0B', priceKobo: 1_000_000, durationValue: 1, durationUnit: 'DAYS', dayCountingMode: null },
    { title: 'VIP Weekly', tier: 'VIP', icon: 'star', color: '#F59E0B', priceKobo: 4_000_000, durationValue: 5, durationUnit: 'DAYS', dayCountingMode: 'ATTENDANCE_DAYS' },
    { title: 'VIP Monthly', tier: 'VIP', icon: 'sparkles', color: '#F59E0B', priceKobo: 15_000_000, durationValue: 20, durationUnit: 'DAYS', dayCountingMode: 'ATTENDANCE_DAYS' },

    { title: '30-Capacity Hall', tier: 'CONFERENCE', icon: 'presentation', color: '#3B82F6', priceKobo: 5_000_000, durationValue: 1, durationUnit: 'DAYS', dayCountingMode: null },
    { title: '50-Capacity Hall', tier: 'CONFERENCE', icon: 'users', color: '#3B82F6', priceKobo: 10_000_000, durationValue: 1, durationUnit: 'DAYS', dayCountingMode: null },

    { title: 'Laptop Add-on', tier: 'ADDON', icon: 'laptop', color: '#6B7280', priceKobo: 200_000, durationValue: 1, durationUnit: 'DAYS', dayCountingMode: null },
    { title: 'Monitor Add-on', tier: 'ADDON', icon: 'monitor', color: '#6B7280', priceKobo: 200_000, durationValue: 1, durationUnit: 'DAYS', dayCountingMode: null },
  ] as const;

  for (const p of samplePlans) {
    await db
      .insert(plans)
      .values({
        title: p.title,
        normalizedTitle: normalizeText(p.title),
        icon: p.icon,
        color: p.color,
        tier: p.tier as any,
        priceKobo: p.priceKobo,
        durationValue: p.durationValue,
        durationUnit: p.durationUnit,
        dayCountingMode: p.dayCountingMode as any,
      })
      .onConflictDoNothing({ target: plans.normalizedTitle, where: sql`status = 'ACTIVE'` });
  }
  console.log('Sample types and plans ready.');
}

try {
  await seedAdmin();
  if (process.argv.includes('--sample')) await seedSamples();
} finally {
  await closeDb();
}
