import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import {
  adminActions,
  adminEvents,
  notificationJobs,
  purchaseReceipts,
  purchaseSessions,
} from '../src/db/schema/index.js';
import { receiptStorage } from '../src/lib/storage.js';
import { createPlan, createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=',
  'base64',
);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
let customer: Awaited<ReturnType<typeof createUser>>;
let admin: Awaited<ReturnType<typeof createUser>>;
let headers: Record<string, string>;
let adminHeaders: Record<string, string>;

beforeEach(async () => {
  vi.spyOn(receiptStorage, 'put').mockResolvedValue(undefined);
  customer = await createUser();
  admin = await createUser({ type: 'ADMIN', name: 'Reviewer' });
  headers = await loginHeaders(customer.id);
  adminHeaders = await loginHeaders(admin.id);
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDb);

async function order(quantity = 2) {
  const plan = await createPlan();
  const res = await request(app)
    .post('/v1/purchases/checkout')
    .set(headers)
    .set('Idempotency-Key', uuidv7())
    .attach('receipt', png, { filename: 'first.png', contentType: 'image/png' })
    .field('items', JSON.stringify([{ planId: plan.id, quantity }]))
    .expect(201);
  return res.body.purchases as any[];
}
const review = (id: string, action: 'verify' | 'reject', body: object) =>
  request(app)
    .post(`/v1/admin/purchases/${id}/${action}`)
    .set(adminHeaders)
    .set('Idempotency-Key', uuidv7())
    .send(body);
const reupload = (id: string, data = jpeg, type = 'image/jpeg') =>
  request(app)
    .post(`/v1/purchases/${id}/receipts`)
    .set(headers)
    .set('Idempotency-Key', uuidv7())
    .attach('receipt', data, { filename: 'second.jpg', contentType: type });
const orderRows = (paymentReference: string) =>
  db
    .select()
    .from(purchaseSessions)
    .where(
      and(
        eq(purchaseSessions.userId, customer.id),
        eq(purchaseSessions.paymentReference, paymentReference),
      ),
    );

describe('receipt re-upload after rejection', () => {
  it('reopens the whole order for review and keeps the rejection on the old receipt', async () => {
    const [first] = await order(2);
    const firstReceipt = first.latestReceipt.id;
    await review(first.id, 'reject', {
      reviewedReceiptId: firstReceipt,
      reason: 'Amount does not match',
    }).expect(200);
    const rejected = await request(app)
      .get(`/v1/me/purchases/${first.id}`)
      .set(headers)
      .expect(200);
    expect(rejected.body).toMatchObject({
      status: 'REJECTED',
      rejectionReason: 'Amount does not match',
      canUploadReceipt: true,
    });

    const res = await reupload(first.id).expect(201);
    expect(res.body).toMatchObject({
      status: 'PENDING_VERIFICATION',
      rejectionReason: null,
      reviewedAt: null,
      canUploadReceipt: true,
      latestReceipt: { version: 2, contentType: 'image/jpeg' },
    });
    const rows = await orderRows(first.paymentReference);
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(row).toMatchObject({
        status: 'PENDING_VERIFICATION',
        latestReceiptId: res.body.latestReceipt.id,
        reviewReason: null,
        reviewedBy: null,
      });

    const detail = await request(app)
      .get(`/v1/admin/purchases/${first.id}`)
      .set(adminHeaders)
      .expect(200);
    expect(detail.body.review).toMatchObject({ reason: null, reviewedAt: null, reviewedBy: null });
    expect(detail.body.receipts.map((r: any) => [r.version, r.review?.outcome ?? null])).toEqual([
      [2, null],
      [1, 'REJECTED'],
    ]);
    expect(detail.body.receipts[1].review).toMatchObject({
      reason: 'Amount does not match',
      reviewedBy: { id: admin.id, name: 'Reviewer' },
      reviewedAt: expect.any(String),
    });

    // Staff see it in the Payments queue as pending, with a second receipt version.
    const queue = await request(app)
      .get('/v1/admin/purchases')
      .set(adminHeaders)
      .query({ status: 'PENDING_VERIFICATION', userId: customer.id })
      .expect(200);
    expect(queue.body.items).toHaveLength(1);
    expect(queue.body.items[0].latestReceipt.version).toBe(2);
    const events = await db
      .select()
      .from(adminEvents)
      .where(eq(adminEvents.type, 'RECEIPT_REPLACED'));
    expect(events.some((e) => e.payload.purchaseId === first.id)).toBe(true);
    const [audit] = await db
      .select()
      .from(adminActions)
      .where(
        and(eq(adminActions.action, 'PURCHASE_REJECTED'), eq(adminActions.targetId, first.id)),
      );
    expect(audit).toMatchObject({
      reason: 'Amount does not match',
      changes: { receiptId: firstReceipt },
    });

    // The old version can no longer be approved; the new one can, and then the order locks.
    await review(first.id, 'verify', { reviewedReceiptId: firstReceipt }).expect(409);
    await review(first.id, 'verify', { reviewedReceiptId: res.body.latestReceipt.id }).expect(200);
    const [newReceipt] = await db
      .select()
      .from(purchaseReceipts)
      .where(eq(purchaseReceipts.id, res.body.latestReceipt.id));
    expect(newReceipt).toMatchObject({ reviewOutcome: 'VERIFIED', reviewedBy: admin.id });
    const verified = await request(app)
      .get(`/v1/me/purchases/${first.id}`)
      .set(headers)
      .expect(200);
    expect(verified.body.canUploadReceipt).toBe(false);
    await reupload(first.id).expect(409);
  });

  it('emails each rejection, including a second one after a re-upload', async () => {
    const [p] = await order(1);
    await review(p.id, 'reject', { reason: 'Blurry' }).expect(200);
    await reupload(p.id).expect(201);
    await review(p.id, 'reject', { reason: 'Still blurry' }).expect(200);
    const jobs = await db
      .select()
      .from(notificationJobs)
      .where(
        and(
          eq(notificationJobs.userId, customer.id),
          eq(notificationJobs.type, 'PURCHASE_REJECTED'),
        ),
      );
    expect(jobs.map((j) => j.payload.reason).sort()).toEqual(['Blurry', 'Still blurry']);
  });

  it('keeps a rejection saved before receipt reviews existed', async () => {
    const [p] = await order(1);
    // How main recorded a rejection: only on the purchase rows.
    const reviewedAt = new Date('2026-10-20T10:00:00Z');
    await db
      .update(purchaseSessions)
      .set({ status: 'REJECTED', reviewReason: 'Old reason', reviewedBy: admin.id, reviewedAt })
      .where(eq(purchaseSessions.paymentReference, p.paymentReference));
    await reupload(p.id).expect(201);
    const [old] = await db
      .select()
      .from(purchaseReceipts)
      .where(eq(purchaseReceipts.id, p.latestReceipt.id));
    expect(old).toMatchObject({
      reviewOutcome: 'REJECTED',
      reviewReason: 'Old reason',
      reviewedBy: admin.id,
      reviewedAt,
    });
  });

  it('applies the same file checks and keeps cancelled orders locked', async () => {
    const [p] = await order(1);
    await review(p.id, 'reject', { reason: 'Wrong account' }).expect(200);
    await reupload(p.id, Buffer.from('GIF89a\x01\x00\x01\x00'), 'image/gif').expect(422);
    await reupload(p.id, png, 'image/jpeg').expect(422);
    await reupload(p.id, Buffer.alloc(4 * 1024 * 1024 + 1, 0xff), 'image/jpeg').expect(413);
    const [still] = await orderRows(p.paymentReference);
    expect(still!.status).toBe('REJECTED');

    const [c] = await order(1);
    await db
      .update(purchaseSessions)
      .set({ status: 'CANCELLED' })
      .where(eq(purchaseSessions.paymentReference, c.paymentReference));
    await reupload(c.id).expect(409);
    const cancelled = await request(app).get(`/v1/me/purchases/${c.id}`).set(headers).expect(200);
    expect(cancelled.body.canUploadReceipt).toBe(false);
  });
});
