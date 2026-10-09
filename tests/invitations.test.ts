import { generateKeyPairSync, sign } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { env } from '../src/config/env.js';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { authAccounts, authSessions, customerInvitations, notificationJobs, users } from '../src/db/schema/index.js';
import { decrypt, keyedHash } from '../src/lib/crypto.js';
import { createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'invitation-test', alg: 'RS256', use: 'sig' }] };
const codes = new Map<string, string>();
let headers: Record<string, string>;
let address = 1;
type Agent = ReturnType<typeof request.agent>;

beforeEach(async () => {
  headers = await loginHeaders((await createUser({ type: 'ADMIN' })).id);
  codes.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') return new Response(JSON.stringify(jwks));
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      const code = (options?.body as URLSearchParams).get('code')!;
      return new Response(JSON.stringify({ id_token: codes.get(code) }));
    }
    throw new Error('Unexpected provider request');
  }));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(closeDb);

async function invited() {
  const email = `${uuidv7()}@example.com`;
  const response = await request(app).post('/v1/admin/users').set(headers).set('Idempotency-Key', uuidv7())
    .send({ name: 'Staff-created customer', email }).expect(201);
  const [invitation] = await db.select().from(customerInvitations).where(eq(customerInvitations.userId, response.body.id as string));
  return { email, userId: response.body.id as string, invitation: invitation!, token: decrypt(invitation!.encryptedToken) };
}

async function begin(agent: Agent, token: string, email: string, subject = uuidv7(), verified = true) {
  const response = await agent.post('/v1/auth/invitations/claim').set('Origin', 'http://localhost:3000')
    .set('X-Forwarded-For', `203.0.113.${address++}`).send({ token, returnPath: '/dashboard' }).expect(200);
  const url = new URL(response.body.url as string);
  const now = Math.floor(Date.now() / 1000);
  const payload = [ { alg: 'RS256', kid: 'invitation-test' },
    { iss: 'https://accounts.google.com', aud: env.GOOGLE_CLIENT_ID, sub: subject, email, email_verified: verified,
      nonce: url.searchParams.get('nonce'), iat: now, exp: now + 3600 } ];
  const encoded = payload.map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  const code = uuidv7();
  codes.set(code, `${encoded}.${sign('RSA-SHA256', Buffer.from(encoded), privateKey).toString('base64url')}`);
  return { response, callback: `/v1/auth/oauth/google/callback?state=${url.searchParams.get('state')}&code=${code}`, subject };
}

async function invitationRow(id: string) {
  return (await db.select().from(customerInvitations).where(eq(customerInvitations.id, id)))[0]!;
}

describe('invitation followed by verified Google sign-in', () => {
  it('requires Google proof and claims the existing USER without duplicate accounts or email login', async () => {
    const fixture = await invited();
    expect(fixture.invitation.tokenHash).toBe(keyedHash('customer-invitation', fixture.token));
    expect(fixture.invitation.tokenHash).not.toBe(fixture.token);
    const agent = request.agent(app);
    const flow = await begin(agent, fixture.token, fixture.email.toUpperCase());
    expect(flow.response.headers['cache-control']).toBe('no-store');
    await agent.get('/v1/me').expect(401); // token admission is not a login
    await agent.get(flow.callback).expect(302);
    const profile = await agent.get('/v1/me').expect(200);
    expect(profile.body).toMatchObject({ id: fixture.userId, role: 'USER', name: 'Staff-created customer', linkedProviders: ['GOOGLE'], profileComplete: true });
    expect(profile.body.emailVerifiedAt).toBeTruthy();
    expect((await invitationRow(fixture.invitation.id)).claimedAt).toBeTruthy();
    expect(await db.select().from(users).where(eq(users.emailNormalized, fixture.email))).toHaveLength(1);
    const admin = await request(app).get(`/v1/admin/users/${fixture.userId}`).set(headers).expect(200);
    expect(admin.body).toMatchObject({ googleLinked: true, invitation: null });
    await request(app).post('/v1/auth/email/request').send({ email: fixture.email }).expect(404);
  });

  it('rejects a different or unverified Google email without consuming the invitation', async () => {
    const fixture = await invited();
    const wrong = request.agent(app);
    const mismatch = await begin(wrong, fixture.token, `${uuidv7()}@example.com`);
    expect((await wrong.get(mismatch.callback).expect(302)).headers.location).toContain('AUTH_CHALLENGE_INVALID');
    await wrong.get('/v1/me').expect(401);
    expect((await invitationRow(fixture.invitation.id)).claimedAt).toBeNull();
    const unverified = request.agent(app);
    const flow = await begin(unverified, fixture.token, fixture.email, uuidv7(), false);
    expect((await unverified.get(flow.callback).expect(302)).headers.location).toContain('AUTH_CHALLENGE_INVALID');
    expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, fixture.userId))).toHaveLength(0);
    const correct = request.agent(app);
    const good = await begin(correct, fixture.token, fixture.email);
    await correct.get(good.callback).expect(302);
    await correct.get('/v1/me').expect(200);
  });

  it('binds claims to the initiating browser and rejects used tokens', async () => {
    const fixture = await invited();
    const agent = request.agent(app);
    const flow = await begin(agent, fixture.token, fixture.email);
    expect((await request(app).get(flow.callback).expect(302)).headers.location).toContain('AUTH_CHALLENGE_INVALID');
    await agent.get(flow.callback).expect(302);
    const replay = await request(app).post('/v1/auth/invitations/claim').set('Origin', 'http://localhost:3000')
      .set('X-Forwarded-For', `203.0.113.${address++}`).send({ token: fixture.token }).expect(400);
    expect(replay.body.code).toBe('AUTH_CHALLENGE_INVALID');
  });

  it('permits one concurrent claim from independently started Google flows', async () => {
    const fixture = await invited();
    const a = request.agent(app), b = request.agent(app);
    const [first, second] = await Promise.all([begin(a, fixture.token, fixture.email), begin(b, fixture.token, fixture.email)]);
    const results = await Promise.all([a.get(first.callback), b.get(second.callback)]);
    expect(results.filter((response) => response.headers.location?.endsWith('/dashboard'))).toHaveLength(1);
    expect(results.filter((response) => response.headers.location?.includes('AUTH_CHALLENGE_INVALID'))).toHaveLength(1);
    expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, fixture.userId))).toHaveLength(1);
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, fixture.userId))).toHaveLength(1);
  });

  it('rechecks expiry, replacement invitations and suspension at callback time', async () => {
    const fixture = await invited();
    const expired = request.agent(app);
    const expiring = await begin(expired, fixture.token, fixture.email);
    await db.update(customerInvitations).set({ expiresAt: new Date(0) }).where(eq(customerInvitations.id, fixture.invitation.id));
    expect((await expired.get(expiring.callback).expect(302)).headers.location).toContain('AUTH_CHALLENGE_INVALID');
    const key = uuidv7();
    const invite = () => request(app).post(`/v1/admin/users/${fixture.userId}/invite`).set(headers).set('Idempotency-Key', key).send({});
    await invite().expect(202);
    await invite().expect(202);
    const [replacement] = await db.select().from(customerInvitations).where(and(eq(customerInvitations.userId, fixture.userId),
      isNull(customerInvitations.revokedAt), isNull(customerInvitations.claimedAt)));
    const agent = request.agent(app);
    const token = decrypt(replacement!.encryptedToken);
    const flow = await begin(agent, token, fixture.email);
    await request(app).post(`/v1/admin/users/${fixture.userId}/suspend`).set(headers).set('Idempotency-Key', uuidv7())
      .send({ reason: 'Account review during invitation' }).expect(200);
    expect((await agent.get(flow.callback).expect(302)).headers.location).toContain('AUTH_CHALLENGE_INVALID');
    expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, fixture.userId))).toHaveLength(0);
    expect(await db.select().from(notificationJobs).where(and(eq(notificationJobs.userId, fixture.userId), eq(notificationJobs.type, 'ACCOUNT_INVITATION')))).toHaveLength(2);
  });

  it('does not transfer an existing Google subject or allow invitations to claim admin roles', async () => {
    const fixture = await invited();
    const owner = await createUser();
    const subject = uuidv7();
    await db.insert(authAccounts).values({ userId: owner.id, provider: 'GOOGLE', providerAccountId: subject });
    const agent = request.agent(app);
    const flow = await begin(agent, fixture.token, fixture.email, subject);
    expect((await agent.get(flow.callback).expect(302)).headers.location).toContain('ACCOUNT_LINK_REQUIRED');
    expect((await db.select().from(authAccounts).where(eq(authAccounts.providerAccountId, subject)))[0]!.userId).toBe(owner.id);
    const promoting = request.agent(app);
    const startedBeforePromotion = await begin(promoting, fixture.token, fixture.email);
    await db.update(users).set({ type: 'ADMIN' }).where(eq(users.id, fixture.userId));
    expect((await promoting.get(startedBeforePromotion.callback).expect(302)).headers.location).toContain('AUTH_CHALLENGE_INVALID');
    expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, fixture.userId))).toHaveLength(0);
    await request(app).post('/v1/auth/invitations/claim').set('Origin', 'http://localhost:3000')
      .set('X-Forwarded-For', `203.0.113.${address++}`).send({ token: fixture.token }).expect(400);
  });

  it('invalidates a still-valid, started claim when staff issues a replacement invitation', async () => {
    const fixture = await invited();
    const oldAgent = request.agent(app);
    const old = await begin(oldAgent, fixture.token, fixture.email);
    await request(app).post(`/v1/admin/users/${fixture.userId}/invite`).set(headers).set('Idempotency-Key', uuidv7()).send({}).expect(202);
    expect((await oldAgent.get(old.callback).expect(302)).headers.location).toContain('AUTH_CHALLENGE_INVALID');
    expect((await invitationRow(fixture.invitation.id)).revokedAt).toBeTruthy();
    const [replacement] = await db.select().from(customerInvitations).where(and(eq(customerInvitations.userId, fixture.userId), isNull(customerInvitations.revokedAt)));
    const newAgent = request.agent(app);
    const current = await begin(newAgent, decrypt(replacement!.encryptedToken), fixture.email);
    await newAgent.get(current.callback).expect(302);
    await newAgent.get('/v1/me').expect(200);
  });

  it('requires an allowed Origin and blocks claiming while already signed in', async () => {
    const fixture = await invited();
    await request(app).post('/v1/auth/invitations/claim').send({ token: fixture.token }).expect(403);
    await request(app).post('/v1/auth/invitations/claim').set('Origin', 'https://evil.example').send({ token: fixture.token }).expect(403);
    await request(app).post('/v1/auth/invitations/claim').set(headers).send({ token: fixture.token }).expect(409);
  });
});
