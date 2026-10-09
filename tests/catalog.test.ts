import { and, eq, inArray, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { adminActions, adminEvents, plans, planTypes, purchaseSessions } from '../src/db/schema/index.js';
import { normalizeText } from '../src/lib/normalize.js';
import * as events from '../src/modules/admin/events.js';
import { createPurchaseWithVoucher, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
let headers: Record<string, string>;
let adminId: string;

const input = (title = `Catalog ${uuidv7()}`) => ({
  title, type: 'VIP', priceKobo: 100_000, durationValue: 4, durationUnit: 'HOURS',
});

async function fixture(overrides: Partial<typeof plans.$inferInsert> = {}) {
  const title = overrides.title ?? `Catalog ${uuidv7()}`;
  const [plan] = await db.insert(plans).values({
    title,
    normalizedTitle: normalizeText(title),
    tier: 'VIP',
    icon: 'star',
    color: '#F59E0B',
    priceKobo: 100_000,
    durationValue: 4,
    durationUnit: 'HOURS',
    ...overrides,
  }).returning();
  return plan!;
}

beforeEach(async () => {
  const admin = await createUser({ type: 'ADMIN' });
  adminId = admin.id;
  headers = await loginHeaders(admin.id);
  for (const name of ['BASIC', 'VIP', 'CONFERENCE', 'ADDON'] as const) {
    const perks = name === 'ADDON' ? '' : `${name} amenities`;
    await db.insert(planTypes).values({ name, perks })
      .onConflictDoUpdate({ target: planTypes.name, set: { perks } });
  }
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDb);

describe('admin catalog writes', () => {
  it('creates and returns type perks, presentation, audit and a live-update event', async () => {
    const body = input();
    const res = await request(app).post('/v1/admin/plans').set(headers).send(body).expect(201);
    expect(res.body).toMatchObject({
      ...body, currency: 'NGN', icon: 'star', color: '#F59E0B', perks: 'VIP amenities',
      status: 'ACTIVE', dayCountingMode: null, archivedAt: null,
    });
    expect(res.body.accessSummary).toContain('closing time');
    const detail = await request(app).get(`/v1/admin/plans/${res.body.id}`).set(headers).expect(200);
    expect(detail.body).toEqual(res.body);
    const actions = await db.select().from(adminActions).where(eq(adminActions.targetId, res.body.id as string));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ adminId, action: 'PLAN_CREATED', requestId: res.headers['x-request-id'] });
    const live = await db.select().from(adminEvents).where(eq(adminEvents.type, 'PLAN_CREATED'));
    expect(live.some((event) => event.payload.planId === res.body.id)).toBe(true);
  });

  it('preserves omitted type and presentation, and applies a changed type', async () => {
    const plan = await fixture({ icon: 'custom-star' });
    const changed = await request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers)
      .send({ priceKobo: 120_000 }).expect(200);
    expect(changed.body).toMatchObject({ type: 'VIP', icon: 'custom-star', perks: 'VIP amenities', priceKobo: 120_000 });
    const type = await request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers)
      .send({ type: 'ADDON' }).expect(200);
    expect(type.body).toMatchObject({ type: 'ADDON', icon: 'plus', color: '#6B7280', perks: '' });
  });

  it('validates the merged duration and supports explicit clearing of day mode', async () => {
    const plan = await fixture({ durationUnit: 'DAYS', durationValue: 5, dayCountingMode: 'ATTENDANCE_DAYS' });
    const missingClear = await request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers)
      .send({ durationUnit: 'HOURS', durationValue: 4 }).expect(422);
    expect(missingClear.body.fieldErrors).toHaveProperty(['body.dayCountingMode']);
    await request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers)
      .send({ dayCountingMode: null }).expect(422);
    const hourly = await request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers)
      .send({ durationUnit: 'HOURS', durationValue: 4, dayCountingMode: null }).expect(200);
    expect(hourly.body).toMatchObject({ durationUnit: 'HOURS', durationValue: 4, dayCountingMode: null });
    await request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers)
      .send({ durationValue: 25 }).expect(422);
    await request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers)
      .send({ durationUnit: 'DAYS' }).expect(422);
    const actions = await db.select().from(adminActions).where(eq(adminActions.targetId, plan.id));
    expect(actions).toHaveLength(1);
  });

  it('rejects invalid creation terms before persisting a plan', async () => {
    for (const terms of [
      { durationUnit: 'DAYS', durationValue: 5 },
      { durationValue: 25 },
      { dayCountingMode: 'ATTENDANCE_DAYS' },
      { priceKobo: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      await request(app).post('/v1/admin/plans').set(headers).send({ ...input(), ...terms }).expect(422);
    }
    await request(app).patch(`/v1/admin/plans/${uuidv7()}`).set(headers).send({}).expect(422);
  });

  it('keeps both independent partial edits under concurrent requests', async () => {
    const plan = await fixture();
    const title = `Concurrent ${uuidv7()}`;
    const responses = await Promise.all([
      request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers).send({ title }),
      request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers).send({ priceKobo: 140_000 }),
    ]);
    expect(responses.map((res) => res.status)).toEqual([200, 200]);
    const detail = await request(app).get(`/v1/admin/plans/${plan.id}`).set(headers).expect(200);
    expect(detail.body).toMatchObject({ title, priceKobo: 140_000, type: 'VIP' });
  });

  it('maps normalized-title conflicts, including concurrent creation, to 409', async () => {
    const title = `  Fullwidth Ａ   ${uuidv7()}  `;
    const canonical = normalizeText(title);
    const responses = await Promise.all([
      request(app).post('/v1/admin/plans').set(headers).send(input(title)),
      request(app).post('/v1/admin/plans').set(headers).send(input(canonical)),
    ]);
    expect(responses.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(responses.find((res) => res.status === 409)!.body.code).toBe('DUPLICATE_PLAN_TITLE');
    const saved = await db.select().from(plans).where(eq(plans.normalizedTitle, canonical));
    expect(saved).toHaveLength(1);
    const other = await fixture();
    await request(app).patch(`/v1/admin/plans/${other.id}`).set(headers).send({ title: canonical }).expect(409);
    const [unchanged] = await db.select().from(plans).where(eq(plans.id, other.id));
    expect(unchanged!.title).toBe(other.title);
  });

  it('rolls back the plan and audit when the event write fails', async () => {
    const title = `Rollback ${uuidv7()}`;
    vi.spyOn(events, 'emitAdminEvent').mockRejectedValueOnce(new Error('Event write failed'));
    await request(app).post('/v1/admin/plans').set(headers).send(input(title)).expect(500);
    expect(await db.select().from(plans).where(eq(plans.normalizedTitle, normalizeText(title)))).toHaveLength(0);
    expect(await db.select().from(adminActions).where(eq(adminActions.adminId, adminId))).toHaveLength(0);
  });

  it('archives and restores with stable repeated responses and correct public visibility', async () => {
    const plan = await fixture();
    const archived = await request(app).post(`/v1/admin/plans/${plan.id}/archive`).set(headers).expect(200);
    expect(archived.body).toMatchObject({ type: 'VIP', status: 'ARCHIVED', perks: 'VIP amenities' });
    expect(archived.body.archivedAt).toEqual(expect.any(String));
    const repeated = await request(app).post(`/v1/admin/plans/${plan.id}/archive`).set(headers).expect(200);
    expect(repeated.body).toEqual(archived.body);
    const hidden = await request(app).get('/v1/plans').query({ search: plan.title }).expect(200);
    expect(hidden.body.items).toEqual([]);
    const admin = await request(app).get('/v1/admin/plans').set(headers)
      .query({ search: plan.title, status: 'ARCHIVED' }).expect(200);
    expect(admin.body.items).toHaveLength(1);
    const restored = await request(app).post(`/v1/admin/plans/${plan.id}/restore`).set(headers).expect(200);
    expect(restored.body).toMatchObject({ type: 'VIP', status: 'ACTIVE', archivedAt: null, perks: 'VIP amenities' });
    const repeatedRestore = await request(app).post(`/v1/admin/plans/${plan.id}/restore`).set(headers).expect(200);
    expect(repeatedRestore.body).toEqual(restored.body);
    const visible = await request(app).get('/v1/plans').query({ search: plan.title }).expect(200);
    expect(visible.body.items).toHaveLength(1);
    expect(visible.body.items[0]).not.toHaveProperty('status');
    const actions = await db.select().from(adminActions).where(eq(adminActions.targetId, plan.id));
    expect(actions.map((action) => action.action).sort()).toEqual(['PLAN_ARCHIVED', 'PLAN_RESTORED']);
  });

  it('leaves a plan archived if a replacement has its active title', async () => {
    const plan = await fixture({ status: 'ARCHIVED', archivedAt: new Date() });
    await fixture({ title: plan.title });
    const res = await request(app).post(`/v1/admin/plans/${plan.id}/restore`).set(headers).expect(409);
    expect(res.body.code).toBe('DUPLICATE_PLAN_TITLE');
    const [saved] = await db.select().from(plans).where(eq(plans.id, plan.id));
    expect(saved!.status).toBe('ARCHIVED');
    expect(saved!.archivedAt).toEqual(plan.archivedAt);
    expect(await db.select().from(adminActions).where(eq(adminActions.targetId, plan.id))).toHaveLength(0);
  });

  it('allows only one of two archived plans with the same title to restore concurrently', async () => {
    const first = await fixture({ status: 'ARCHIVED', archivedAt: new Date() });
    const second = await fixture({ title: first.title, status: 'ARCHIVED', archivedAt: new Date() });
    const responses = await Promise.all([first, second].map((plan) =>
      request(app).post(`/v1/admin/plans/${plan.id}/restore`).set(headers)));
    expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);
    const actions = await db.select().from(adminActions).where(inArray(adminActions.targetId, [first.id, second.id]));
    expect(actions).toHaveLength(1);
  });

  it('returns structured missing-record errors and enforces admin and CSRF guards', async () => {
    const id = uuidv7();
    for (const path of [`/v1/admin/plans/${id}/archive`, `/v1/admin/plans/${id}/restore`]) {
      const res = await request(app).post(path).set(headers).expect(404);
      expect(res.body.code).toBe('NOT_FOUND');
    }
    await request(app).get(`/v1/admin/plans/${id}`).set(headers).expect(404);
    await request(app).patch(`/v1/admin/plans/${id}`).set(headers).send({ priceKobo: 100_000 }).expect(404);
    const userHeaders = await loginHeaders((await createUser()).id);
    await request(app).post('/v1/admin/plans').set(userHeaders).send(input()).expect(403);
    await request(app).post('/v1/admin/plans').set('Cookie', headers.Cookie!)
      .set('Origin', headers.Origin!).send(input()).expect(403);
    await request(app).get('/v1/admin/plans').expect(401);
  });

  it('rejects null characters before reaching PostgreSQL text parameters', async () => {
    await request(app).post('/v1/admin/plans').set(headers).send(input('Bad\0 title')).expect(422);
    const [type] = await db.select().from(planTypes).where(eq(planTypes.name, 'BASIC'));
    await request(app).patch(`/v1/admin/types/${type!.id}`).set(headers).send({ perks: 'Bad\0 perks' }).expect(422);
    await request(app).get('/v1/plans').query({ search: 'Bad\0 search' }).expect(422);
  });

  it('updates type perks across current views without changing existing purchase terms', async () => {
    const { purchase, plan, snapshot } = await createPurchaseWithVoucher((await createUser()).id);
    const [basic] = await db.select().from(planTypes).where(eq(planTypes.name, 'BASIC'));
    await request(app).patch(`/v1/admin/types/${basic!.id}`).set(headers).send({ perks: 'Solar Power, Water' }).expect(200);
    await request(app).patch(`/v1/admin/plans/${plan.id}`).set(headers)
      .send({ title: `Changed ${uuidv7()}`, priceKobo: 240_000 }).expect(200);
    const detail = await request(app).get(`/v1/admin/plans/${plan.id}`).set(headers).expect(200);
    expect(detail.body.perks).toBe('Solar Power, Water');
    const publicView = await request(app).get('/v1/plans').query({ search: detail.body.title }).expect(200);
    expect(publicView.body.items[0].perks).toBe('Solar Power, Water');
    const types = await request(app).get('/v1/admin/types').set(headers).expect(200);
    expect(types.body.items).toHaveLength(4);
    expect(types.body.items.find((type: { name: string }) => type.name === 'BASIC').perks).toBe('Solar Power, Water');
    const [saved] = await db.select().from(purchaseSessions).where(eq(purchaseSessions.id, purchase.id));
    expect(saved!.planSnapshot).toEqual(snapshot);
    expect(saved!.expectedAmountKobo).toBe(purchase.expectedAmountKobo);
    const [action] = await db.select().from(adminActions).where(and(eq(adminActions.targetId, basic!.id), eq(adminActions.adminId, adminId)));
    expect(action!.changes).toMatchObject({ before: { perks: 'BASIC amenities' }, after: { perks: 'Solar Power, Water' } });
    const cleared = await request(app).patch(`/v1/admin/types/${basic!.id}`).set(headers).send({ perks: '' }).expect(200);
    expect(cleared.body.perks).toBe('');
    await request(app).patch(`/v1/admin/types/${uuidv7()}`).set(headers).send({ perks: '' }).expect(404);
  });
});

const pageCases = (['public', 'admin'] as const).flatMap((audience) =>
  (['priceKobo', 'title', 'createdAt'] as const).flatMap((sort) =>
    (['asc', 'desc'] as const).map((order) => ({ audience, sort, order }))));

describe('catalog pagination', () => {
  it.each(pageCases)('paginates $audience by $sort $order without skipping tied rows', async ({ audience, sort, order }) => {
    const prefix = uuidv7();
    const rows = [];
    for (const [i, suffix] of ['echo', 'alpha', 'delta', 'charlie', 'bravo'].entries()) {
      rows.push(await fixture({
        title: `${prefix} ${suffix}`,
        priceKobo: 100_000 * (Math.floor(i / 2) + 1),
        createdAt: new Date(Date.parse('2026-10-01T12:00:00Z') + Math.floor(i / 2)),
      }));
    }
    await fixture({ title: `${prefix} daily`, durationUnit: 'DAYS', durationValue: 1 });
    await fixture({ title: `${prefix} archived`, status: 'ARCHIVED', archivedAt: new Date() });
    const path = audience === 'public' ? '/v1/plans' : '/v1/admin/plans';
    const filters = { search: prefix, durationUnit: 'HOURS', sort, order,
      ...(audience === 'admin' ? { status: 'ACTIVE' } : {}) };
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await request(app).get(path).set(audience === 'admin' ? headers : {})
        .query({ ...filters, limit: 2, ...(cursor ? { cursor } : {}) }).expect(200);
      ids.push(...res.body.items.map((plan: { id: string }) => plan.id));
      cursor = res.body.nextCursor as string | null;
      if (++pages > 3) throw new Error('Pagination did not terminate');
    } while (cursor);
    const expected = rows.sort((a, b) => {
      const left = sort === 'title' ? a.title : sort === 'priceKobo' ? a.priceKobo : a.createdAt.getTime();
      const right = sort === 'title' ? b.title : sort === 'priceKobo' ? b.priceKobo : b.createdAt.getTime();
      const comparison = (left < right ? -1 : left > right ? 1 : 0)
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      return order === 'asc' ? comparison : -comparison;
    }).map((plan) => plan.id);
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(rows.length);
  });

  it('rejects malformed, mistyped and differently scoped cursors, while permitting a new limit', async () => {
    const prefix = uuidv7();
    for (let i = 0; i < 3; i++) await fixture({ title: `${prefix} ${i}` });
    const filters = { search: prefix, sort: 'priceKobo', order: 'asc' };
    const first = await request(app).get('/v1/plans').query({ ...filters, limit: 1 }).expect(200);
    const cursor = first.body.nextCursor as string;
    const second = await request(app).get('/v1/plans').query({ ...filters, limit: 3, cursor }).expect(200);
    expect(second.body.items).toHaveLength(2);
    for (const changes of [{ search: 'different' }, { sort: 'title' }, { order: 'desc' }, { durationUnit: 'DAYS' }]) {
      await request(app).get('/v1/plans').query({ ...filters, ...changes, cursor }).expect(422);
    }
    await request(app).get('/v1/admin/plans').set(headers).query({ ...filters, cursor }).expect(422);
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    for (const invalid of ['garbage!', Buffer.from('[]').toString('base64url'),
      Buffer.from(JSON.stringify({ ...parsed, id: 'invalid' })).toString('base64url'),
      Buffer.from(JSON.stringify({ ...parsed, value: 'not-a-number' })).toString('base64url')]) {
      const res = await request(app).get('/v1/plans').query({ ...filters, cursor: invalid }).expect(422);
      expect(res.body.fieldErrors).toHaveProperty(['query.cursor']);
    }
  });

  it('treats search wildcard characters as literal text', async () => {
    const prefix = uuidv7();
    const matching = await fixture({ title: `${prefix} 10%_\\ offer` });
    await fixture({ title: `${prefix} 10abc offer` });
    const res = await request(app).get('/v1/plans').query({ search: `${prefix} 10%_\\` }).expect(200);
    expect(res.body.items.map((plan: { id: string }) => plan.id)).toEqual([matching.id]);
  });

  it.each(['asc', 'desc'])('uses IDs to break tied admin titles in %s order', async (order) => {
    const title = `Same title ${uuidv7()}`;
    const rows = [await fixture({ title })];
    for (let i = 0; i < 3; i++) rows.push(await fixture({ title, status: 'ARCHIVED', archivedAt: new Date() }));
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i++) {
      const res = await request(app).get('/v1/admin/plans').set(headers).query({
        search: title, sort: 'title', order, limit: 1, ...(cursor ? { cursor } : {}),
      }).expect(200);
      ids.push(res.body.items[0].id as string);
      cursor = res.body.nextCursor as string | null;
    }
    const expected = rows.map((plan) => plan.id).sort();
    expect(ids).toEqual(order === 'asc' ? expected : expected.reverse());
    expect(cursor).toBeNull();
  });

  it('accepts the cursor produced for a long Unicode title', async () => {
    const prefix = uuidv7().slice(-6);
    const title = `${prefix} ${'界'.repeat(70)}`;
    await fixture({ title: `${title}a` });
    const second = await fixture({ title: `${title}b` });
    const first = await request(app).get('/v1/plans').query({ search: prefix, sort: 'title', limit: 1 }).expect(200);
    const next = await request(app).get('/v1/plans').query({
      search: prefix, sort: 'title', limit: 1, cursor: first.body.nextCursor,
    }).expect(200);
    expect(next.body.items[0].id).toBe(second.id);
    expect(next.body.nextCursor).toBeNull();
  });

  it.each(['asc', 'desc'])('preserves timestamp microseconds when paging %s', async (order) => {
    const prefix = uuidv7();
    const rows = [];
    for (let i = 1; i <= 3; i++) {
      const plan = await fixture({ title: `${prefix} ${i}` });
      await db.update(plans).set({
        createdAt: sql`${`2026-10-01T12:00:00.00000${i}Z`}::timestamptz`,
      }).where(eq(plans.id, plan.id));
      rows.push(plan);
    }
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 3; i++) {
      const res = await request(app).get('/v1/plans').query({
        search: prefix, sort: 'createdAt', order, limit: 1, ...(cursor ? { cursor } : {}),
      }).expect(200);
      ids.push(res.body.items[0].id as string);
      cursor = res.body.nextCursor as string | null;
    }
    expect(cursor).toBeNull();
    expect(ids).toEqual((order === 'asc' ? rows : rows.reverse()).map((plan) => plan.id));
  });
});
