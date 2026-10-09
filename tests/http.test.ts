import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app.js';
import { closeDb } from '../src/db/client.js';
import { buildApi } from '../src/http/api.js';
import { createUser, loginCookie, loginHeaders } from './helpers.js';
import * as maintenance from '../src/modules/system/maintenance.js';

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

  it('rejects a forged staff cookie instead of granting admin access', async () => {
    const cookie = 'megatron_staff_token=mock_token_123';
    await request(app).get('/v1/me').set('Cookie', cookie).expect(401);
    await request(app).get('/v1/admin/config').set('Cookie', cookie).expect(401);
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
    const res = await request(app)
      .get('/v1/auth/oauth/google/url?intent=INVALID')
      .expect(422);
    expect(res.body.fieldErrors).toHaveProperty(['query.intent']);
  });

  it('requires an Idempotency-Key on keyed writes', async () => {
    const user = await createUser();
    const res = await request(app)
      .post('/v1/purchases')
      .set(await loginHeaders(user.id))
      .send({ planId: '0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f80' })
      .expect(422);
    expect(res.body.fieldErrors).toHaveProperty(['headers.Idempotency-Key']);
  });

  it('rejects cookie-authenticated writes from other origins', async () => {
    const user = await createUser();
    const headers = await loginHeaders(user.id);
    const cookie = headers.Cookie;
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
      .set('X-CSRF-Token', headers['X-CSRF-Token'])
      .expect(204);
    await request(app).get('/v1/me').set('Cookie', cookie).expect(401); // revoked
  });

  it('returns a session-bound CSRF token and requires it for authenticated writes', async () => {
    const user = await createUser();
    const headers = await loginHeaders(user.id);
    const token = await request(app).get('/v1/auth/csrf').set('Cookie', headers.Cookie).expect(200);
    expect(token.body.token).toBe(headers['X-CSRF-Token']);
    expect(token.headers['cache-control']).toBe('no-store');
    await request(app).post('/v1/auth/logout').set('Cookie', headers.Cookie)
      .set('Origin', headers.Origin).expect(403);
    await request(app).post('/v1/auth/logout').set(headers).expect(204);
  });

  it('lets a customer clear an optional phone number without undoing name completion', async () => {
    const user = await createUser({ name: 'Ada', phone: '+2348000000000' });
    const res = await request(app).patch('/v1/me').set(await loginHeaders(user.id))
      .send({ phone: null }).expect(200);
    expect(res.body).toMatchObject({ phone: null, profileComplete: true });
  });

  it('protects the cron endpoint', async () => {
    const outcome = { notificationsSent: 0, notificationsFailed: 0, notificationsSkipped: 0,
      notificationsRetried: 0, notificationsDeferred: true, sessionsExpired: 0, requestKeysDeleted: 0,
      uploadsCleaned: 0, uploadCleanupFailed: 0, oauthStatesDeleted: 0, invitationsDeleted: 0,
      authSessionsDeleted: 0, rateLimitsDeleted: 0, emailVerificationsDeleted: 0, adminEventsDeleted: 0 };
    const run = vi.spyOn(maintenance, 'runMaintenance').mockResolvedValue(outcome);
    try {
      await request(app).get('/v1/internal/cron/run').expect(401);
      await request(app).get('/v1/internal/cron/run').set('Authorization', 'Bearer wrong-secret').expect(401);
      expect(run).not.toHaveBeenCalled();
      const response = await request(app).get('/v1/internal/cron/run').set('Authorization', 'Bearer test-cron-secret-123').expect(200, outcome);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(run).toHaveBeenCalledOnce();
    } finally { run.mockRestore(); }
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
      'getCsrfToken',
      'claimCustomerInvitation',
      'inviteCustomer',
      'getUser',
      'getMe',
      'updateMe',
      'logout',
      'listPlans',
      'startPlanPurchase',
      'uploadPlanPurchaseReceipt',
      'listMyPurchaseSessions',
      'getMyPurchaseSession',
      'checkVoucher',
      'listVouchers',
      'getActiveSession',
      'getPastSessions',
      'listUsers',
      'addUser',
      'updateUser',
      'suspendUser',
      'reactivateUser',
      'deleteUser',
      'adminListPlans',
      'adminGetPlan',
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
      'checkInVoucher',
      'rejectPurchase',
      'verifyPurchase',
      'adminListVouchers',
      'getVoucher',
      'resendVoucher',
      'revokeVoucher',
      'checkInExistingSession',
      'listActiveSessions',
      'listPastSessions',
      'getSession',
      'listTodayCheckIns',
      'terminateSession',
    ]) {
      expect(ids, id).toContain(id);
    }
  });

  it('gives every operation responses', () => {
    for (const op of ops) expect(Object.keys(op.responses ?? {}).length).toBeGreaterThan(0);
  });

  it('does not advertise removed email or Apple authentication', () => {
    expect(document.paths).not.toHaveProperty('/v1/auth/email/request');
    expect(document.paths).not.toHaveProperty('/v1/auth/email/otp');
    expect(document.paths).not.toHaveProperty('/v1/auth/email/magic-link');
    expect(document.paths).not.toHaveProperty('/v1/auth/oauth/apple/callback');
  });

  it('documents the bounded multipart receipt and required bank evidence contracts', () => {
    const receipt = document.paths?.['/v1/purchases/{id}/receipts']?.post;
    expect(receipt?.requestBody).toMatchObject({
      required: true,
      content: { 'multipart/form-data': { schema: {
        type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } },
      } } },
    });
    const verify = document.paths?.['/v1/admin/purchases/{id}/verify']?.post;
    expect(verify?.requestBody).toMatchObject({
      required: true,
      content: { 'application/json': { schema: { required: [
        'reviewedReceiptId', 'verifiedPaymentReference', 'verifiedPaymentDestinationId', 'verifiedAmountKobo',
      ] } } },
    });
  });
});
