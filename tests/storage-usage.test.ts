import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { env } from '../src/config/env.js';
import { closeDb, getDb } from '../src/db/client.js';
import { purchaseReceipts } from '../src/db/schema/index.js';
import { receiptStorage } from '../src/lib/storage.js';
import { createPlan, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=',
  'base64',
);
let adminHeaders: Record<string, string>;

beforeEach(async () => {
  adminHeaders = await loginHeaders((await createUser({ type: 'ADMIN' })).id);
  vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  env.RECEIPT_STORAGE = undefined;
  env.STORAGE_LIMIT_BYTES = undefined;
});
afterAll(async () => {
  await db.execute(sql`drop schema if exists storage cascade`);
  await closeDb();
});
const usage = () => request(app).get('/v1/admin/storage/usage').set(adminHeaders);

async function checkout() {
  const customer = await createUser();
  const plan = await createPlan();
  const res = await request(app)
    .post('/v1/purchases/checkout')
    .set(await loginHeaders(customer.id))
    .set('Idempotency-Key', uuidv7())
    .attach('receipt', png, { filename: 'r.png', contentType: 'image/png' })
    .field('items', JSON.stringify([{ planId: plan.id }]))
    .expect(201);
  return res.body.purchases[0].latestReceipt.id as string;
}

describe('storage usage', () => {
  it('counts stored receipts, leaves out purged ones, and has no total or limit on S3', async () => {
    const before = (await usage().expect(200)).body;
    expect(before).toMatchObject({ driver: 's3', totalBytes: null, limitBytes: null });
    const receiptId = await checkout();
    const after = (await usage().expect(200)).body;
    expect(after.receiptsCount - before.receiptsCount).toBe(1);
    expect(after.receiptsBytes - before.receiptsBytes).toBe(png.length);
    await db
      .update(purchaseReceipts)
      .set({ purgedAt: new Date(), storageKey: null })
      .where(eq(purchaseReceipts.id, receiptId));
    const purged = (await usage().expect(200)).body;
    expect(purged.receiptsCount).toBe(before.receiptsCount);
    expect(new Date(purged.updatedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('sums every bucket in storage.objects and defaults the limit to 1 GiB on Supabase', async () => {
    env.RECEIPT_STORAGE = 'supabase';
    // Without the Supabase storage schema the total is unknown, not an error.
    expect((await usage().expect(200)).body).toMatchObject({
      driver: 'supabase',
      totalBytes: null,
      limitBytes: 1_073_741_824,
    });
    await db.execute(sql`create schema if not exists storage`);
    await db.execute(
      sql`create table if not exists storage.objects (bucket_id text, name text, metadata jsonb)`,
    );
    await db.execute(sql`insert into storage.objects values
      ('receipts', 'receipts/a', '{"size": 3000000000, "mimetype": "image/png"}'),
      ('avatars', 'b.png', '{"size": 1500}'),
      ('avatars', 'folder/', null)`);
    expect((await usage().expect(200)).body.totalBytes).toBe(3_000_001_500);
    env.STORAGE_LIMIT_BYTES = 100 * 1_073_741_824;
    expect((await usage().expect(200)).body.limitBytes).toBe(100 * 1_073_741_824);
  });

  it('is staff only', async () => {
    const customer = await createUser();
    await request(app)
      .get('/v1/admin/storage/usage')
      .set(await loginHeaders(customer.id))
      .expect(403);
  });
});
