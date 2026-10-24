import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { plans, planTypes } from '../src/db/schema/index.js';
import { createUser, loginHeaders } from './helpers.js';

const app = createApp();
let headers: Record<string, string>;
const input = (title = `Plan ${uuidv7()}`) => ({
  title,
  type: 'VIP',
  priceKobo: 100_000,
  durationValue: 4,
  durationUnit: 'HOURS',
});
beforeEach(async () => {
  headers = await loginHeaders((await createUser({ type: 'ADMIN' })).id);
  await getDb()
    .insert(planTypes)
    .values({ name: 'VIP', perks: 'Wifi, Power' })
    .onConflictDoUpdate({ target: planTypes.name, set: { perks: 'Wifi, Power' } });
});
afterAll(closeDb);
function add(body = input()) {
  return request(app).post('/v1/admin/plans').set(headers).send(body);
}

describe('main catalog lifecycle', () => {
  it('creates with type perks and preserves omitted type on updates', async () => {
    const created = await add().expect(201);
    expect(created.body).toMatchObject({ type: 'VIP', perks: 'Wifi, Power' });
    const updated = await request(app)
      .patch(`/v1/admin/plans/${created.body.id}`)
      .set(headers)
      .send({ priceKobo: 120_000 })
      .expect(200);
    expect(updated.body).toMatchObject({
      type: 'VIP',
      icon: created.body.icon,
      color: '#F59E0B',
      perks: 'Wifi, Power',
    });
  });
  it('archives and restores a plan, hiding archived plans from customers', async () => {
    const created = await add().expect(201);
    await request(app).post(`/v1/admin/plans/${created.body.id}/archive`).set(headers).expect(200);
    const publicList = await request(app)
      .get('/v1/plans')
      .query({ search: created.body.title })
      .expect(200);
    expect(publicList.body.items).toHaveLength(0);
    const restored = await request(app)
      .post(`/v1/admin/plans/${created.body.id}/restore`)
      .set(headers)
      .expect(200);
    expect(restored.body).toMatchObject({
      id: created.body.id,
      type: 'VIP',
      status: 'ACTIVE',
      archivedAt: null,
    });
  });
  it('returns conflicts for normalized duplicate creates, edits and restores', async () => {
    const body = input();
    const created = await add(body).expect(201);
    await add({ ...body, title: body.title.toUpperCase() }).expect(409);
    const second = await add().expect(201);
    await request(app)
      .patch(`/v1/admin/plans/${second.body.id}`)
      .set(headers)
      .send({ title: body.title })
      .expect(409);
    await request(app).post(`/v1/admin/plans/${created.body.id}/archive`).set(headers).expect(200);
    await add(body).expect(201);
    await request(app).post(`/v1/admin/plans/${created.body.id}/restore`).set(headers).expect(409);
  });
  it('validates merged duration on a partial update and supports clearing a day mode', async () => {
    const body = {
      ...input(),
      durationValue: 3,
      durationUnit: 'DAYS',
      dayCountingMode: 'ATTENDANCE_DAYS',
    };
    const created = await add(body).expect(201);
    await request(app)
      .patch(`/v1/admin/plans/${created.body.id}`)
      .set(headers)
      .send({ durationUnit: 'HOURS' })
      .expect(422);
    await request(app)
      .patch(`/v1/admin/plans/${created.body.id}`)
      .set(headers)
      .send({ durationUnit: 'HOURS', dayCountingMode: null })
      .expect(200);
    await request(app)
      .patch(`/v1/admin/plans/${created.body.id}`)
      .set(headers)
      .send({ durationValue: 25 })
      .expect(422);
  });
  it('honors catalog filtering, sorting and cursor pages', async () => {
    const prefix = `Paging ${uuidv7()}`;
    for (const price of [30_000, 10_000, 20_000])
      await add({ ...input(`${prefix} ${price}`), priceKobo: price }).expect(201);
    const first = await request(app)
      .get('/v1/plans')
      .query({ search: prefix, limit: 2, sort: 'priceKobo', order: 'asc' })
      .expect(200);
    expect(first.body.items.map((p: any) => p.priceKobo)).toEqual([10_000, 20_000]);
    expect(first.body.nextCursor).toBeTruthy();
    const last = await request(app)
      .get('/v1/plans')
      .query({
        search: prefix,
        limit: 2,
        sort: 'priceKobo',
        order: 'asc',
        cursor: first.body.nextCursor,
      })
      .expect(200);
    expect(last.body.items.map((p: any) => p.priceKobo)).toEqual([30_000]);
    await request(app).get('/v1/plans').query({ cursor: 'invalid' }).expect(422);
    const [saved] = await getDb().select().from(plans).where(eq(plans.id, first.body.items[0].id));
    expect(saved!.tier).toBe('VIP');
  });
});
