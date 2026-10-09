import { and, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { config } from '../src/config/index.js';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { adminActions, notificationJobs, planTypes, plans, purchaseReceipts, purchaseSessions, receiptObjectReservations, requestKeys, users, vouchers } from '../src/db/schema/index.js';
import { decrypt } from '../src/lib/crypto.js';
import * as crypto from '../src/lib/crypto.js';
import { AppError } from '../src/lib/errors.js';
import { S3ReceiptStorage } from '../src/lib/storage.js';
import * as events from '../src/modules/admin/events.js';
import { MULTIPART_MAX_BYTES } from '../src/modules/purchases/upload.js';
import { cleanReceiptObjects } from '../src/modules/system/maintenance.js';
import { createPlan, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=', 'base64');
const pdf = Buffer.from('%PDF-1.4\nReceipt test\n%%EOF');

function uniquePdfReceipt() {
  return Buffer.from(`%PDF-1.4\n% Test receipt ${uuidv7()}\n%%EOF`);
}

let userId: string;
let headers: Record<string, string>;
let adminHeaders: Record<string, string>;
let adminId: string;
const objects = new Map<string, Buffer>();

beforeEach(async () => {
  const user = await createUser();
  const admin = await createUser({ type: 'ADMIN' });
  userId = user.id;
  adminId = admin.id;
  headers = await loginHeaders(user.id);
  adminHeaders = await loginHeaders(admin.id);
  objects.clear();
  vi.spyOn(S3ReceiptStorage.prototype, 'put').mockImplementation(async (key, data) => { objects.set(key, Buffer.from(data)); });
  vi.spyOn(S3ReceiptStorage.prototype, 'delete').mockImplementation(async (key) => { objects.delete(key); });
  await db.insert(planTypes).values({ name: 'BASIC', perks: 'Solar Power, Water' })
    .onConflictDoUpdate({ target: planTypes.name, set: { perks: 'Solar Power, Water' } });
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDb);

async function start(planId?: string, key = uuidv7(), actorHeaders = headers) {
  const plan = planId ?? (await createPlan()).id;
  return request(app).post('/v1/purchases').set(actorHeaders).set('Idempotency-Key', key)
    .send({ planId: plan }).expect(201);
}

function upload(id: string, key = uuidv7(), data = png, contentType = 'image/png', actorHeaders = headers) {
  return request(app).post(`/v1/purchases/${id}/receipts`).set(actorHeaders).set('Idempotency-Key', key)
    .attach('file', data, { filename: contentType === 'image/png' ? 'receipt.png' : 'receipt.pdf', contentType });
}

function verifyBody(receiptId: string, reference = `BANK-${uuidv7()}`) {
  return { reviewedReceiptId: receiptId, verifiedPaymentReference: reference,
    verifiedPaymentDestinationId: config.paymentDestinations.find((destination) => destination.active)!.id,
    verifiedAmountKobo: 100_000 };
}

describe('purchase creation', () => {
  it('freezes plan perks and config instructions, ignoring client-owned prices', async () => {
    const plan = await createPlan();
    const response = await request(app).post('/v1/purchases').set(headers).set('Idempotency-Key', uuidv7())
      .send({ planId: plan.id, priceKobo: 1, paymentInstructions: { accountNumber: 'attacker' } }).expect(201);
    const destination = config.paymentDestinations.find((account) => account.active)!;
    expect(response.body).toMatchObject({ status: 'AWAITING_RECEIPT', expectedAmountKobo: plan.priceKobo,
      latestReceipt: null, voucher: null, receipts: [], canUploadReceipt: true,
      paymentInstructions: { destinationId: destination.id, accountNumber: destination.accountNumber, amountKobo: plan.priceKobo },
      plan: { perks: [{ key: 'Solar Power', label: 'Solar Power' }, { key: 'Water', label: 'Water' }] },
    });
    await db.update(plans).set({ priceKobo: 240_000, title: `Changed ${uuidv7()}` }).where(eq(plans.id, plan.id));
    await db.update(planTypes).set({ perks: 'New perk' }).where(eq(planTypes.name, 'BASIC'));
    const detail = await request(app).get(`/v1/me/purchases/${response.body.id}`).set(headers).expect(200);
    expect(detail.body.plan).toEqual(response.body.plan);
    expect(detail.body.paymentInstructions).toEqual(response.body.paymentInstructions);
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    expect(user!.lastPurchaseAt).toBeNull();
  });

  it('creates once under concurrent same-key requests and replays after plan archival', async () => {
    const plan = await createPlan();
    const key = uuidv7();
    const responses = await Promise.all(Array.from({ length: 3 }, () => start(plan.id, key)));
    expect(responses.every((response) => response.body.id === responses[0]!.body.id)).toBe(true);
    expect(await db.select().from(purchaseSessions).where(eq(purchaseSessions.userId, userId))).toHaveLength(1);
    await db.update(plans).set({ status: 'ARCHIVED', archivedAt: new Date() }).where(eq(plans.id, plan.id));
    expect((await start(plan.id, key)).body).toEqual(responses[0]!.body);
    await request(app).post('/v1/purchases').set(headers).set('Idempotency-Key', uuidv7()).send({ planId: plan.id }).expect(409);
    await request(app).post('/v1/purchases').set(headers).set('Idempotency-Key', key)
      .send({ planId: (await createPlan()).id }).expect(409);
  });
});

describe('receipt transactions', () => {
  it('persists private bytes and version metadata and issues one encrypted voucher with a queued notification', async () => {
    const purchase = await start();
    const key = uuidv7();
    const submitted = await upload(purchase.body.id as string, key).expect(201);
    expect(submitted.body).toMatchObject({ isFirstReceipt: true,
      purchase: { status: 'PENDING_VERIFICATION', canUploadReceipt: true,
        latestReceipt: { version: 1, originalFilename: 'receipt.png', contentType: 'image/png', sizeBytes: png.length } },
      voucher: { status: 'UNUSED', codeHint: expect.any(String), code: expect.stringMatching(/^MGV-/) },
    });
    const [receipt] = await db.select().from(purchaseReceipts).where(eq(purchaseReceipts.purchaseSessionId, purchase.body.id as string));
    expect(objects.get(receipt!.storageKey)).toEqual(png);
    expect(await db.select().from(receiptObjectReservations).where(eq(receiptObjectReservations.storageKey, receipt!.storageKey))).toHaveLength(0);
    const [voucher] = await db.select().from(vouchers).where(eq(vouchers.purchaseSessionId, purchase.body.id as string));
    expect(decrypt(voucher!.encryptedCode)).toBe(submitted.body.voucher.code);
    const [savedKey] = await db.select().from(requestKeys).where(and(eq(requestKeys.actorId, userId), eq(requestKeys.key, key)));
    expect(JSON.stringify(savedKey!.responseBody)).not.toContain(submitted.body.voucher.code);
    const jobs = await db.select().from(notificationJobs).where(eq(notificationJobs.userId, userId));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.type).toBe('VOUCHER_ISSUED');
    expect(JSON.stringify(jobs[0]!.payload)).not.toContain(submitted.body.voucher.code);
    const replayed = await upload(purchase.body.id as string, key).expect(201);
    expect(replayed.body).toEqual(submitted.body);
    expect(objects.size).toBe(1);
    await upload(purchase.body.id as string, key, pdf, 'application/pdf').expect(409);
  });

  it('serializes concurrent submissions into versions and retains the voucher and first-submission time', async () => {
    const purchase = await start();
    const results = await Promise.all([
      upload(purchase.body.id as string).expect(201),
      upload(purchase.body.id as string, uuidv7(), pdf, 'application/pdf').expect(201),
    ]);
    expect(results.map((result) => result.body.isFirstReceipt).sort()).toEqual([false, true]);
    expect(results[0]!.body.voucher.code).toBe(results[1]!.body.voucher.code);
    const detail = await request(app).get(`/v1/me/purchases/${purchase.body.id}`).set(headers).expect(200);
    expect(detail.body.receipts.map((receipt: { version: number }) => receipt.version)).toEqual([2, 1]);
    const first = results.find((result) => result.body.isFirstReceipt)!;
    expect(detail.body.submittedAt).toBe(first.body.purchase.submittedAt);
    expect(await db.select().from(vouchers).where(eq(vouchers.purchaseSessionId, purchase.body.id as string))).toHaveLength(1);
    expect(await db.select().from(notificationJobs).where(eq(notificationJobs.userId, userId))).toHaveLength(1);
  });

  it('leaves no receipt, voucher, key or notification when storage fails and permits a same-key retry', async () => {
    const purchase = await start();
    const key = uuidv7();
    vi.spyOn(S3ReceiptStorage.prototype, 'put').mockRejectedValueOnce(new AppError('STORAGE_UNAVAILABLE', 'unavailable'));
    await upload(purchase.body.id as string, key).expect(503);
    expect(await db.select().from(purchaseReceipts).where(eq(purchaseReceipts.purchaseSessionId, purchase.body.id as string))).toHaveLength(0);
    expect(await db.select().from(vouchers).where(eq(vouchers.purchaseSessionId, purchase.body.id as string))).toHaveLength(0);
    expect(await db.select().from(requestKeys).where(and(eq(requestKeys.actorId, userId), eq(requestKeys.key, key)))).toHaveLength(0);
    expect(await db.select().from(notificationJobs).where(eq(notificationJobs.userId, userId))).toHaveLength(0);
    await upload(purchase.body.id as string, key).expect(201);
  });

  it('rolls back later database work and cleans an uploaded object when the transaction fails', async () => {
    const purchase = await start();
    vi.spyOn(events, 'emitAdminEvent').mockRejectedValueOnce(new Error('event failure'));
    await upload(purchase.body.id as string).expect(500);
    expect(objects.size).toBe(0);
    const detail = await request(app).get(`/v1/me/purchases/${purchase.body.id}`).set(headers).expect(200);
    expect(detail.body).toMatchObject({ status: 'AWAITING_RECEIPT', latestReceipt: null, voucher: null });
    expect(await db.select().from(notificationJobs).where(eq(notificationJobs.userId, userId))).toHaveLength(0);
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    expect(user!.lastPurchaseAt).toBeNull();
  });

  it('retains a committed object after a response failure and recovers through the saved key', async () => {
    const purchase = await start();
    const key = uuidv7();
    const decryptSpy = vi.spyOn(crypto, 'decrypt').mockImplementationOnce(() => { throw new Error('Response decryption failed'); });
    await upload(purchase.body.id as string, key).expect(500);
    expect(objects.size).toBe(1);
    expect(await db.select().from(purchaseReceipts).where(eq(purchaseReceipts.purchaseSessionId, purchase.body.id as string))).toHaveLength(1);
    decryptSpy.mockRestore();
    await upload(purchase.body.id as string, key).expect(201);
    expect(objects.size).toBe(1);
  });

  it('retains a durable journal when rollback cleanup fails, then cron removes the unreferenced object', async () => {
    const purchase = await start();
    vi.spyOn(events, 'emitAdminEvent').mockRejectedValueOnce(new Error('synthetic event failure'));
    vi.spyOn(S3ReceiptStorage.prototype, 'delete').mockRejectedValueOnce(new Error('synthetic delete failure'));
    await upload(purchase.body.id as string).expect(500);
    expect(objects.size).toBe(1);
    const objectKey = [...objects.keys()][0]!;
    const [reservation] = await db.select().from(receiptObjectReservations).where(eq(receiptObjectReservations.storageKey, objectKey));
    expect(reservation).toBeDefined();
    expect(await db.select().from(purchaseReceipts).where(eq(purchaseReceipts.storageKey, objectKey))).toHaveLength(0);
    await db.update(receiptObjectReservations).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(receiptObjectReservations.id, reservation!.id));
    const result = await cleanReceiptObjects(db, { storage: { delete: async (key) => { objects.delete(key); } } });
    expect(result.uploadsCleaned).toBe(1);
    expect(objects.size).toBe(0);
    expect(await db.select().from(receiptObjectReservations).where(eq(receiptObjectReservations.id, reservation!.id))).toHaveLength(0);
  });

  it('validates file bytes, field count, allowed origin and the inclusive size boundary', async () => {
    const purchase = await start();
    await upload(purchase.body.id as string, uuidv7(), Buffer.from('<html>not png</html>')).expect(422);
    await upload(purchase.body.id as string, uuidv7(), pdf, 'image/png').expect(422);
    await request(app).post(`/v1/purchases/${purchase.body.id}/receipts`).set(headers).set('Idempotency-Key', uuidv7())
      .field('extra', 'bad').attach('file', png, { filename: 'r.png', contentType: 'image/png' }).expect(422);
    await request(app).post(`/v1/purchases/${purchase.body.id}/receipts`).set(headers).set('Idempotency-Key', uuidv7())
      .attach('file', png, { filename: 'r.png', contentType: 'image/png' })
      .attach('file', png, { filename: 'r2.png', contentType: 'image/png' }).expect(422);
    const exact = Buffer.alloc(MULTIPART_MAX_BYTES);
    png.copy(exact);
    await upload(purchase.body.id as string, uuidv7(), exact).expect(201);
    await upload(purchase.body.id as string, uuidv7(), Buffer.concat([exact, Buffer.from('x')])).expect(413);
    await request(app).post(`/v1/purchases/${purchase.body.id}/receipts`).set('Cookie', headers.Cookie!)
      .set('Origin', headers.Origin!).set('Idempotency-Key', uuidv7()).attach('file', png, { filename: 'r.png' }).expect(403);
    expect((await request(app).get('/v1/info').expect(200)).body.receiptUploads.maxBytes).toBe(MULTIPART_MAX_BYTES);
  });
});

describe('purchase and voucher access', () => {
  it('returns owned details and download links, hides storage internals, and blocks other customers', async () => {
    const purchase = await start();
    const receipt = uniquePdfReceipt();
    const submitted = await upload(purchase.body.id as string, uuidv7(), receipt, 'application/pdf').expect(201);
    const receiptId = submitted.body.purchase.latestReceipt.id as string;
    const otherHeaders = await loginHeaders((await createUser()).id);
    await request(app).get(`/v1/me/purchases/${purchase.body.id}`).set(otherHeaders).expect(404);
    await upload(purchase.body.id as string, uuidv7(), receipt, 'application/pdf', otherHeaders).expect(404);
    const url = `/v1/me/purchases/${purchase.body.id}/receipts/${receiptId}/url`;
    await request(app).get(url).set(otherHeaders).expect(404);
    const signed = await request(app).get(url).set(headers).expect(200);
    expect(signed.headers['cache-control']).toBe('no-store');
    expect(new URL(signed.body.url as string).searchParams.get('response-content-disposition')).toContain('attachment;');
    const code = submitted.body.voucher.code as string;
    const voucher = await request(app).get(`/v1/me/vouchers/${encodeURIComponent(code.toLowerCase().replace(/-/g, ' '))}`).set(headers).expect(200);
    expect(voucher.body.code).toBe(code);
    await request(app).get(`/v1/me/vouchers/${code}`).set(otherHeaders).expect(404);
    expect(JSON.stringify(submitted.body)).not.toMatch(/storageKey|encryptedCode|codeHash/);
    const admin = await request(app).get(`/v1/admin/purchases/${purchase.body.id}`).set(adminHeaders).expect(200);
    expect(admin.body.latestReceipt).toMatchObject({ version: 1, duplicateOf: [], checksum: expect.any(String) });
    await request(app).get(`/v1/admin/purchases/${purchase.body.id}/receipts/${receiptId}/url`).set(adminHeaders).expect(200);
  });

  it('paginates by exact timestamps, applies WAT date filters and binds cursors to the owner', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const purchase = await start();
      ids.push(purchase.body.id as string);
      await db.update(purchaseSessions).set({ createdAt: sql`${`2026-10-02T22:59:59.00000${i}Z`}::timestamptz` })
        .where(eq(purchaseSessions.id, purchase.body.id as string));
    }
    const outside = await start();
    await db.update(purchaseSessions).set({ createdAt: new Date('2026-10-02T23:00:00Z') })
      .where(eq(purchaseSessions.id, outside.body.id as string));
    const query = { order: 'asc', status: 'AWAITING_RECEIPT', createdFrom: '2026-10-02', createdTo: '2026-10-02', limit: 2 };
    const first = await request(app).get('/v1/me/purchases').set(headers).query(query).expect(200);
    const second = await request(app).get('/v1/me/purchases').set(headers).query({ ...query, cursor: first.body.nextCursor }).expect(200);
    const third = await request(app).get('/v1/me/purchases').set(headers).query({ ...query, cursor: second.body.nextCursor }).expect(200);
    expect([...first.body.items, ...second.body.items, ...third.body.items].map((purchase: { id: string }) => purchase.id)).toEqual(ids);
    expect(third.body.nextCursor).toBeNull();
    const otherHeaders = await loginHeaders((await createUser()).id);
    await request(app).get('/v1/me/purchases').set(otherHeaders).query({ ...query, cursor: first.body.nextCursor }).expect(422);
    await request(app).get('/v1/me/purchases').set(headers).query({ ...query, status: 'VERIFIED', cursor: first.body.nextCursor }).expect(422);
    await request(app).get('/v1/me/purchases').set(headers).query({ createdFrom: '2026-10-03', createdTo: '2026-10-02' }).expect(422);
  });

  it('paginates voucher summaries without exposing full codes and rejects a changed cursor scope', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const purchase = await start();
      const receipt = await upload(purchase.body.id as string).expect(201);
      ids.push(receipt.body.voucher.id as string);
    }
    const query = { order: 'asc', status: 'UNUSED', limit: 2 };
    const first = await request(app).get('/v1/me/vouchers').set(headers).query(query).expect(200);
    const second = await request(app).get('/v1/me/vouchers').set(headers)
      .query({ ...query, cursor: first.body.nextCursor }).expect(200);
    expect([...first.body.items, ...second.body.items].map((voucher: { id: string }) => voucher.id)).toEqual(ids);
    expect(first.body.items[0]).not.toHaveProperty('code');
    expect(second.body.nextCursor).toBeNull();
    const otherHeaders = await loginHeaders((await createUser()).id);
    await request(app).get('/v1/me/vouchers').set(otherHeaders).query({ ...query, cursor: first.body.nextCursor }).expect(422);
    await request(app).get('/v1/me/vouchers').set(headers)
      .query({ ...query, status: 'REVOKED', cursor: first.body.nextCursor }).expect(422);
  });
});

describe('bank review', () => {
  it('requires explicit bank evidence, checks amount and receipt version, and replays verification', async () => {
    const purchase = await start();
    const first = await upload(purchase.body.id as string).expect(201);
    const second = await upload(purchase.body.id as string, uuidv7(), pdf, 'application/pdf').expect(201);
    const path = `/v1/admin/purchases/${purchase.body.id}/verify`;
    await request(app).post(path).set(adminHeaders).set('Idempotency-Key', uuidv7()).send({ reviewedReceiptId: second.body.purchase.latestReceipt.id }).expect(422);
    await request(app).post(path).set(adminHeaders).set('Idempotency-Key', uuidv7()).send(verifyBody(first.body.purchase.latestReceipt.id as string)).expect(409);
    const body = verifyBody(second.body.purchase.latestReceipt.id as string);
    await request(app).post(path).set(adminHeaders).set('Idempotency-Key', uuidv7()).send({ ...body, verifiedAmountKobo: 1 }).expect(409);
    const key = uuidv7();
    const verified = await request(app).post(path).set(adminHeaders).set('Idempotency-Key', key).send(body).expect(200);
    expect(verified.body).toMatchObject({ status: 'VERIFIED', review: { reviewedReceiptId: body.reviewedReceiptId, verifiedAmountKobo: 100_000 } });
    const replay = await request(app).post(path).set(adminHeaders).set('Idempotency-Key', key).send(body).expect(200);
    expect(replay.body).toEqual(verified.body);
    await upload(purchase.body.id as string).expect(409);
    expect(await db.select().from(adminActions).where(and(eq(adminActions.adminId, adminId), eq(adminActions.targetId, purchase.body.id as string)))).toHaveLength(1);
  });

  it('prevents a normalized bank reference from approving two purchases concurrently', async () => {
    const first = await start();
    const otherHeaders = await loginHeaders((await createUser()).id);
    const second = await start(undefined, uuidv7(), otherHeaders);
    const receipt = uniquePdfReceipt();
    const firstReceipt = await upload(first.body.id as string, uuidv7(), receipt, 'application/pdf').expect(201);
    const secondReceipt = await upload(second.body.id as string, uuidv7(), receipt, 'application/pdf', otherHeaders).expect(201);
    const reference = `transfer-${uuidv7()}`;
    const results = await Promise.all([
      { purchase: first, receipt: firstReceipt, reference },
      { purchase: second, receipt: secondReceipt, reference: `  ${reference.toUpperCase()}  ` },
    ].map((item) => request(app).post(`/v1/admin/purchases/${item.purchase.body.id}/verify`).set(adminHeaders)
      .set('Idempotency-Key', uuidv7()).send(verifyBody(item.receipt.body.purchase.latestReceipt.id as string, item.reference))));
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)!.body.code).toBe('PAYMENT_ALREADY_USED');
    const duplicates = await request(app).get(`/v1/admin/purchases/${first.body.id}`).set(adminHeaders).expect(200);
    expect(duplicates.body.hasDuplicateReceipt).toBe(true);
    expect(duplicates.body.latestReceipt.duplicateOf).toEqual([
      { purchaseId: second.body.id, receiptId: secondReceipt.body.purchase.latestReceipt.id },
    ]);
  });

  it('rejects and revokes atomically, hides the revoked code, and queues one notification', async () => {
    const purchase = await start();
    const receipt = await upload(purchase.body.id as string).expect(201);
    const body = { reviewedReceiptId: receipt.body.purchase.latestReceipt.id as string, reason: 'Transfer could not be confirmed.' };
    const path = `/v1/admin/purchases/${purchase.body.id}/reject`;
    const key = uuidv7();
    const rejected = await request(app).post(path).set(adminHeaders).set('Idempotency-Key', key).send(body).expect(200);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', rejectionReason: body.reason, voucher: { status: 'REVOKED' } });
    expect((await request(app).post(path).set(adminHeaders).set('Idempotency-Key', key).send(body).expect(200)).body).toEqual(rejected.body);
    const voucher = await request(app).get(`/v1/me/vouchers/${receipt.body.voucher.id}`).set(headers).expect(200);
    expect(voucher.body.code).toBeNull();
    await upload(purchase.body.id as string).expect(409);
    const jobs = await db.select().from(notificationJobs).where(and(eq(notificationJobs.userId, userId), eq(notificationJobs.type, 'PURCHASE_REJECTED')));
    expect(jobs).toHaveLength(1);
  });
});
