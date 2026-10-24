import { readFileSync } from 'node:fs';
import { asc, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { plans } from '../src/db/schema/index.js';
import { buildApi } from '../src/http/api.js';
import { normalizeText } from '../src/lib/normalize.js';
import { freeIcon, ICONS_BY_KIND, PLAN_ICONS, planKind } from '../src/modules/catalog/icons.js';
import { createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
let headers: Record<string, string>;

beforeEach(async () => {
  headers = await loginHeaders((await createUser({ type: 'ADMIN' })).id);
});
afterAll(closeDb);

const body = (over: Record<string, unknown> = {}) => ({
  title: `Plan ${uuidv7()}`,
  type: 'BASIC',
  priceKobo: 100_000,
  durationValue: 2,
  durationUnit: 'HOURS',
  ...over,
});
const add = (over: Record<string, unknown> = {}) =>
  request(app).post('/v1/admin/plans').set(headers).send(body(over));
const patch = (id: string, b: object) =>
  request(app).patch(`/v1/admin/plans/${id}`).set(headers).send(b);
const archive = (id: string) => request(app).post(`/v1/admin/plans/${id}/archive`).set(headers);
const restore = (id: string) => request(app).post(`/v1/admin/plans/${id}/restore`).set(headers);
async function takenIcons(exceptId?: string) {
  const rows = await db
    .select({ id: plans.id, icon: plans.icon })
    .from(plans)
    .where(eq(plans.status, 'ACTIVE'));
  return new Set(rows.filter((r) => r.id !== exceptId).map((r) => r.icon));
}
/** Frees an icon held by an active plan another test file left behind. */
async function release(icon: string) {
  await db
    .update(plans)
    .set({ status: 'ARCHIVED', archivedAt: new Date() })
    .where(sql`${plans.icon} = ${icon} and ${plans.status} = 'ACTIVE'`);
}

describe('plan icons', () => {
  it('rejects an icon another active plan has, naming that plan', async () => {
    await release('moon');
    const first = await add({ icon: 'moon' }).expect(201);
    expect(first.body.icon).toBe('moon');
    const clash = await add({ icon: 'moon' }).expect(422);
    expect(clash.body.fieldErrors['body.icon'][0]).toContain(first.body.title);
    const other = await add().expect(201);
    await patch(other.body.id, { icon: 'moon' }).expect(422);
    // Archived plans keep theirs and do not block.
    await archive(first.body.id).expect(200);
    await add({ icon: 'moon' }).expect(201);
    await add({ icon: 'banana' }).expect(422);
  });

  it.each([
    ['hourly', { type: 'BASIC', durationUnit: 'HOURS', durationValue: 3 }],
    ['single day', { type: 'BASIC', durationUnit: 'DAYS', durationValue: 1 }],
    [
      'multi-day',
      { type: 'BASIC', durationUnit: 'DAYS', durationValue: 5, dayCountingMode: 'ATTENDANCE_DAYS' },
    ],
    ['VIP', { type: 'VIP', durationUnit: 'HOURS', durationValue: 2 }],
    ['conference', { type: 'CONFERENCE', durationUnit: 'DAYS', durationValue: 1 }],
    ['add-on', { type: 'ADDON', durationUnit: 'DAYS', durationValue: 1 }],
  ])('picks the first free icon for a %s plan', async (_kind, terms) => {
    const kind = planKind({ ...terms, tier: terms.type } as any);
    const expected = freeIcon(kind, await takenIcons());
    const res = await add(terms).expect(201);
    expect(res.body.icon).toBe(expected);
    expect([...ICONS_BY_KIND[kind], ...PLAN_ICONS]).toContain(res.body.icon);
  });

  it('keeps the icon when the type changes; the colour follows the tier', async () => {
    const created = await add().expect(201);
    const changed = await patch(created.body.id, { type: 'VIP' }).expect(200);
    expect(changed.body).toMatchObject({ icon: created.body.icon, type: 'VIP', color: '#F59E0B' });
  });

  it('gives a restored plan the next free icon for its kind when its own was taken', async () => {
    await release('leaf');
    const old = await add({ icon: 'leaf' }).expect(201);
    await archive(old.body.id).expect(200);
    await add({ icon: 'leaf' }).expect(201);
    const expected = freeIcon(planKind({ ...body(), tier: 'BASIC' } as any), await takenIcons());
    const back = await restore(old.body.id).expect(200);
    expect(back.body).toMatchObject({ status: 'ACTIVE', icon: expected });
    expect(back.body.icon).not.toBe('leaf');
  });

  it('documents the icon set as an enum', () => {
    const doc = buildApi().document as any;
    expect(doc.components.schemas.PlanIcon.enum).toEqual([...PLAN_ICONS]);
  });
});

type Fixture = readonly [
  tier: 'BASIC' | 'VIP' | 'CONFERENCE' | 'ADDON',
  unit: 'HOURS' | 'DAYS',
  value: number,
  icon: string,
  status: 'ACTIVE' | 'ARCHIVED',
];

/** Runs 0012 twice over only these plans (inserted in this order) and rolls everything back. */
async function backfill(fixtures: readonly Fixture[]) {
  const migration = readFileSync(
    new URL('../drizzle/0012_plan-icons.sql', import.meta.url),
    'utf8',
  );
  const rollback = new Error('rollback');
  let result: { first: string[]; second: string[] } | undefined;
  await expect(
    db.transaction(async (tx) => {
      // Only the fixtures count as active here.
      await tx.update(plans).set({ status: 'ARCHIVED', archivedAt: new Date() });
      const base = Date.now();
      const ids: string[] = [];
      for (const [i, [tier, unit, value, icon, status]] of fixtures.entries()) {
        const title = `Backfill ${uuidv7()}`;
        const [row] = await tx
          .insert(plans)
          .values({
            title,
            normalizedTitle: normalizeText(title),
            icon,
            color: '#000000',
            tier,
            priceKobo: 100_000,
            durationUnit: unit,
            durationValue: value,
            dayCountingMode: unit === 'DAYS' && value > 1 ? 'ATTENDANCE_DAYS' : null,
            status,
            createdAt: new Date(base + i * 1000),
          })
          .returning();
        ids.push(row!.id);
      }
      const icons = async () => {
        const rows = await tx.select().from(plans).orderBy(asc(plans.createdAt));
        return ids.map((id) => rows.find((r) => r.id === id)!.icon);
      };
      await tx.execute(sql.raw(migration));
      const first = await icons();
      await tx.execute(sql.raw(migration));
      result = { first, second: await icons() };
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  return result!;
}

describe('migration 0012 backfill', () => {
  it('gives active plans unique icons in creation order and maps legacy names', async () => {
    const { first, second } = await backfill([
      ['BASIC', 'HOURS', 1, 'clock', 'ACTIVE'],
      ['BASIC', 'HOURS', 4, 'clock', 'ACTIVE'],
      ['BASIC', 'DAYS', 5, 'calendar-week', 'ACTIVE'],
      ['BASIC', 'DAYS', 20, 'calendar-month', 'ACTIVE'],
      ['VIP', 'HOURS', 4, 'star', 'ACTIVE'],
      ['VIP', 'DAYS', 1, 'star', 'ACTIVE'],
      ['ADDON', 'DAYS', 1, 'plus', 'ARCHIVED'],
      ['CONFERENCE', 'DAYS', 1, 'banana', 'ACTIVE'],
      ['ADDON', 'DAYS', 1, 'plus', 'ACTIVE'],
    ]);
    expect(first).toEqual([
      'clock',
      'timer',
      'calendar-range',
      'calendar-days',
      'star',
      'crown',
      'key-round',
      'presentation',
      'key-round',
    ]);
    expect(second).toEqual(first);
  });

  it('replaces an icon from another kind, such as the old fixed Basic clock', async () => {
    const { first, second } = await backfill([
      // Before per-plan icons, every Basic plan made through the API was stored as 'clock'.
      ['BASIC', 'DAYS', 20, 'clock', 'ACTIVE'],
      ['BASIC', 'HOURS', 1, 'clock', 'ACTIVE'],
      ['BASIC', 'DAYS', 1, 'clock', 'ACTIVE'],
      ['VIP', 'DAYS', 5, 'clock', 'ACTIVE'],
      ['CONFERENCE', 'DAYS', 1, 'users', 'ACTIVE'],
      ['BASIC', 'DAYS', 7, 'clock', 'ARCHIVED'],
    ]);
    expect(first).toEqual(['calendar-days', 'clock', 'sun', 'crown', 'users', 'clock']);
    expect(second).toEqual(first);
  });
});
