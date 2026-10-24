import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
// @ts-expect-error Test helper is a standalone JS module.
import { startLocalS3 } from '../scripts/local-s3.mjs';
// @ts-expect-error Test helper is a standalone JS module.
import { startLocalSupabaseStorage } from '../scripts/local-supabase-storage.mjs';
import { createApp } from '../src/create-app.js';
import { env, parseEnv } from '../src/config/env.js';
import { closeDb } from '../src/db/client.js';
import { receiptStorage, S3ReceiptStore, SupabaseReceiptStore } from '../src/lib/storage.js';
import { createPlan, createUser, loginHeaders } from './helpers.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=',
  'base64',
);
let s3: any;
let supabase: any;
const saved = { ...env };

beforeAll(async () => {
  s3 = await startLocalS3();
  supabase = await startLocalSupabaseStorage();
  Object.assign(env, s3.settings, { S3_FORCE_PATH_STYLE: true }, supabase.settings);
});
afterAll(async () => {
  for (const key of Object.keys(env) as (keyof typeof env)[]) delete env[key];
  Object.assign(env, saved);
  await s3?.close();
  await supabase?.close();
  await closeDb();
});

describe.each([
  ['S3', () => new S3ReceiptStore()],
  ['Supabase Storage', () => new SupabaseReceiptStore()],
])('%s receipt driver', (_name, make) => {
  it('stores bytes with their type and signs a short-lived attachment link', async () => {
    const store = make();
    const key = `receipts/${uuidv7()}`;
    await store.put(key, png, 'image/png');
    const link = await store.download(key, 'image/png', 'my receipt.png');
    const expires = new Date(link.expiresAt).getTime() - Date.now();
    expect(expires).toBeGreaterThan(0);
    expect(expires).toBeLessThanOrEqual(900_000);
    const file = await fetch(link.url);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/png');
    expect(file.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(png);
  });

  it('answers NOT_FOUND for a key with no object', async () => {
    await expect(make().download(`receipts/${uuidv7()}`, 'image/png', null)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('deletes in batches and counts already-missing keys as deleted', async () => {
    const store = make();
    const keys = [`receipts/${uuidv7()}`, `receipts/${uuidv7()}`];
    for (const key of keys) await store.put(key, png, 'image/png');
    const gone = `receipts/${uuidv7()}`;
    const result = await store.deleteMany([...keys, gone]);
    expect(result).toEqual({ deleted: [...keys, gone], failed: [] });
    for (const key of keys)
      await expect(store.download(key, 'image/png', null)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
  });
});

describe('driver selection', () => {
  it('uses RECEIPT_STORAGE, with S3 when unset', () => {
    env.RECEIPT_STORAGE = 'supabase';
    expect(receiptStorage.driver()).toBeInstanceOf(SupabaseReceiptStore);
    env.RECEIPT_STORAGE = undefined;
    expect(receiptStorage.driver()).toBeInstanceOf(S3ReceiptStore);
  });

  it.each([
    [
      'supabase',
      'SUPABASE_SERVICE_ROLE_KEY',
      { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_RECEIPTS_BUCKET: 'receipts' },
    ],
    ['s3', 'S3_SECRET_ACCESS_KEY', { S3_BUCKET: 'receipts', S3_ACCESS_KEY_ID: 'id' }],
  ])('fails at startup when RECEIPT_STORAGE=%s is missing %s', (driver, missing, rest) => {
    const base = {
      DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      HASH_SECRET: 'x'.repeat(48),
      VOUCHER_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
    };
    expect(() => parseEnv({ ...base, RECEIPT_STORAGE: driver, ...rest })).toThrow(missing);
    expect(() => parseEnv({ ...base })).not.toThrow();
  });

  it('runs checkout and receipt links end to end on Supabase Storage', async () => {
    env.RECEIPT_STORAGE = 'supabase';
    try {
      const app = createApp();
      const customer = await createUser();
      const headers = await loginHeaders(customer.id);
      const plan = await createPlan();
      const order = await request(app)
        .post('/v1/purchases/checkout')
        .set(headers)
        .set('Idempotency-Key', uuidv7())
        .attach('receipt', png, { filename: 'receipt.png', contentType: 'image/png' })
        .field('items', JSON.stringify([{ planId: plan.id }]))
        .expect(201);
      const p = order.body.purchases[0];
      const link = await request(app)
        .get(`/v1/me/purchases/${p.id}/receipts/${p.latestReceipt.id}/url`)
        .set(headers)
        .expect(200);
      expect(link.body.url.startsWith(supabase.settings.SUPABASE_URL)).toBe(true);
      const file = await fetch(link.body.url);
      expect(Buffer.from(await file.arrayBuffer())).toEqual(png);
      // The service role key never leaves the server.
      expect(JSON.stringify(link.body)).not.toContain(supabase.settings.SUPABASE_SERVICE_ROLE_KEY);
    } finally {
      env.RECEIPT_STORAGE = undefined;
    }
  });
});
