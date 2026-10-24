import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/create-app.js';
import { closeDb } from '../src/db/client.js';
import { buildApi } from '../src/http/api.js';
import { createUser, loginCookie } from './helpers.js';

const app = createApp();
afterAll(closeDb);

describe('HTTP plumbing', () => {
  it('serves health and business info', async () => {
    await request(app).get('/v1/health').expect(200, { ok: true, db: 'up' });
    const info = await request(app).get('/v1/info').expect(200);
    expect(info.body.timezone).toBe('Africa/Lagos');
    expect(info.body.upcoming).toHaveLength(7);
  });

  it('returns the §13 error body with a request id', async () => {
    const res = await request(app).get('/v1/me').expect(401);
    expect(res.body).toMatchObject({ code: 'UNAUTHENTICATED', requestId: expect.any(String) });
    expect(res.headers['x-request-id']).toBe(res.body.requestId);
  });

  it('signs in with a session cookie and returns the profile', async () => {
    const user = await createUser({ name: 'Ada' });
    const res = await request(app)
      .get('/v1/me')
      .set('Cookie', await loginCookie(user.id))
      .expect(200);
    expect(res.body).toMatchObject({
      id: user.id,
      name: 'Ada',
      role: 'USER',
      profileComplete: true,
    });
  });

  it('blocks customers from admin routes and suspended accounts everywhere', async () => {
    const user = await createUser();
    await request(app)
      .get('/v1/admin/config')
      .set('Cookie', await loginCookie(user.id))
      .expect(403);
    const suspended = await createUser({ status: 'SUSPENDED' });
    const res = await request(app)
      .get('/v1/me')
      .set('Cookie', await loginCookie(suspended.id))
      .expect(403);
    expect(res.body.code).toBe('ACCOUNT_INACTIVE');
  });

  it('lets admins read config', async () => {
    const admin = await createUser({ type: 'ADMIN' });
    const res = await request(app)
      .get('/v1/admin/config')
      .set('Cookie', await loginCookie(admin.id))
      .expect(200);
    expect(res.body.schedule.weekly.sun).toBe('closed');
  });

  it('validates input with field errors', async () => {
    const user = await createUser();
    const res = await request(app)
      .patch('/v1/me')
      .set('Cookie', await loginCookie(user.id))
      .set('Origin', 'http://localhost:3000')
      .send({ phone: 'nope' })
      .expect(422);
    expect(res.body.fieldErrors).toHaveProperty(['body.phone']);
  });

  it('requires an Idempotency-Key on keyed writes', async () => {
    const user = await createUser();
    const res = await request(app)
      .post('/v1/purchases')
      .set('Cookie', await loginCookie(user.id))
      .set('Origin', 'http://localhost:3000')
      .send({ planId: '0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f80' })
      .expect(422);
    expect(res.body.fieldErrors).toHaveProperty(['headers.Idempotency-Key']);
  });

  it('rejects cookie-authenticated writes from other origins', async () => {
    const user = await createUser();
    const cookie = await loginCookie(user.id);
    await request(app)
      .post('/v1/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .expect(403);
    await request(app).post('/v1/auth/logout').set('Cookie', cookie).expect(403); // no Origin
    await request(app)
      .post('/v1/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .expect(204);
    await request(app).get('/v1/me').set('Cookie', cookie).expect(401); // revoked
  });

  it('serves implemented admin session history', async () => {
    const user = await createUser({ type: 'ADMIN' });
    const res = await request(app)
      .get('/v1/admin/sessions')
      .set('Cookie', await loginCookie(user.id))
      .expect(200);
    expect(res.body.items).toEqual(expect.any(Array));
  });

  it('protects the cron endpoint', async () => {
    await request(app).get('/v1/internal/cron/run').expect(401);
    await request(app)
      .get('/v1/internal/cron/run')
      .set('Authorization', 'Bearer test-cron-secret-123')
      .expect(200);
  });
});

describe('OpenAPI document', () => {
  const { document } = buildApi();
  const ops = Object.values(document.paths ?? {}).flatMap((item) =>
    Object.values(item as Record<string, { operationId?: string; responses?: object }>),
  );

  it('documents every spec operation once', () => {
    const ids = ops.map((o) => o.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [
      'getOAuthURL',
      'completeOAuth',
      'getMe',
      'updateMe',
      'logout',
      'listPlans',
      'startPlanPurchase',
      'uploadPlanPurchaseReceipt',
      'listMyPurchaseSessions',
      'getMyPurchaseSession',
      'getActiveSession',
      'getPastSessions',
      'listUsers',
      'addUser',
      'updateUser',
      'suspendUser',
      'reactivateUser',
      'deleteUser',
      'adminListPlans',
      'addPlan',
      'updatePlan',
      'archivePlan',
      'restorePlan',
      'listTypes',
      'updateType',
      'listPurchaseSessions',
      'getPurchaseSession',
      'getCheckInDetails',
      'confirmAndCheckIn',
      'rejectPurchase',
      'checkInExistingSession',
      'listActiveSessions',
      'listPastSessions',
      'getSession',
      'listTodayCheckIns',
      'terminateSession',
      'checkoutPlanPurchases',
      'getMyReceiptUrl',
      'getReceiptUrl',
      'verifyPurchase',
      'adminGetPlan',
      'getUser',
      'runCron',
      'updateAdminConfig',
      'streamCustomerEvents',
      'confirmEmailChange',
      'authorizeOAuth',
      'createDeskSale',
      'changeUserRole',
    ]) {
      expect(ids, id).toContain(id);
    }
  });

  it('has a handler for every operation (none answer 501)', () => {
    const { operations } = buildApi();
    expect(operations.filter((op) => !op.hasHandler).map((op) => op.operationId)).toEqual([]);
  });

  it('gives every operation responses', () => {
    for (const op of ops) expect(Object.keys(op.responses ?? {}).length).toBeGreaterThan(0);
  });
});
