import { generateKeyPairSync, sign } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { config } from '../src/config/index.js';
import { env } from '../src/config/env.js';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { authAccounts, authSessions, oauthStates, users } from '../src/db/schema/index.js';
import { keyedHash } from '../src/lib/crypto.js';
import { enforceAuthRateLimit } from '../src/modules/auth/rate-limit.js';
import { provisionBootstrapAdmin } from '../src/modules/auth/provision.js';
import { createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'google-test-key', alg: 'RS256', use: 'sig' }] };
const codes = new Map<string, string>();
let address = 1;
let fetchMock: ReturnType<typeof vi.fn>;
type Agent = ReturnType<typeof request.agent>;

function signedIdentity(nonce: string, identity: { subject: string; email: string }) {
  const now = Math.floor(Date.now() / 1000);
  const encoded = [
    { alg: 'RS256', kid: 'google-test-key' },
    { iss: 'https://accounts.google.com', aud: env.GOOGLE_CLIENT_ID, sub: identity.subject,
      email: identity.email, email_verified: true, nonce, iat: now, exp: now + 3600 },
  ].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  return `${encoded}.${sign('RSA-SHA256', Buffer.from(encoded), privateKey).toString('base64url')}`;
}

async function begin(agent: Agent, input: {
  identity?: { subject: string; email: string }; headers?: Record<string, string>; intent?: 'LOGIN' | 'LINK';
} = {}) {
  const identity = input.identity ?? { subject: uuidv7(), email: `${uuidv7()}@example.com` };
  const started = await agent.get(`/v1/auth/oauth/google/url?intent=${input.intent ?? 'LOGIN'}&returnPath=/dashboard`)
    .set('X-Forwarded-For', `198.51.100.${address++}`)
    .set(input.headers ?? {}).expect(200);
  const url = new URL(started.body.url as string);
  const state = url.searchParams.get('state')!;
  const code = uuidv7();
  codes.set(code, signedIdentity(url.searchParams.get('nonce')!, identity));
  return { state, code, identity, url, started,
    callback: `/v1/auth/oauth/google/callback?state=${encodeURIComponent(state)}&code=${code}` };
}

beforeEach(() => {
  codes.clear();
  fetchMock = vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') return new Response(JSON.stringify(jwks));
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      const body = options?.body as URLSearchParams;
      const idToken = codes.get(body.get('code') ?? '');
      return new Response(JSON.stringify(idToken ? { id_token: idToken } : { error: 'invalid_grant' }), { status: idToken ? 200 : 400 });
    }
    throw new Error('Unexpected upstream request');
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());
afterAll(closeDb);

describe('Google-only authentication', () => {
  it('stores hashed state, supplies PKCE and binds the flow to its browser', async () => {
    const flow = await begin(request.agent(app));
    const [row] = await db.select().from(oauthStates).where(eq(oauthStates.stateHash, keyedHash('oauth-state', flow.state)));
    expect(row).toBeDefined();
    expect(row!.stateHash).not.toBe(flow.state);
    expect(row!.browserBindingHash).toBeTruthy();
    expect(flow.url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(flow.url.searchParams.get('code_challenge')).toBeTruthy();
    expect(flow.started.headers['cache-control']).toBe('no-store');
    expect(flow.started.get('Set-Cookie')?.join(';')).toContain('HttpOnly');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates a USER only after verified Google ownership and issues real session cookies', async () => {
    const agent = request.agent(app);
    const flow = await begin(agent);
    const completed = await agent.get(flow.callback).expect(302);
    expect(completed.headers.location).toBe('http://localhost:3000/dashboard');
    const me = await agent.get('/v1/me').expect(200);
    expect(me.body).toMatchObject({ email: flow.identity.email, role: 'USER', name: null, profileComplete: false, linkedProviders: ['GOOGLE'] });
    expect(me.body.emailVerifiedAt).toBeTruthy();
    const tokenRequest = fetchMock.mock.calls.find((call) => String(call[0]) === 'https://oauth2.googleapis.com/token');
    expect((tokenRequest?.[1] as RequestInit).body).toBeInstanceOf(URLSearchParams);
    expect(((tokenRequest?.[1] as RequestInit).body as URLSearchParams).get('code_verifier')).toBeTruthy();
    const csrf = await agent.get('/v1/auth/csrf').expect(200);
    await agent.patch('/v1/me').set('Origin', 'http://localhost:3000').send({ name: 'Ada' }).expect(403);
    const updated = await agent.patch('/v1/me').set('Origin', 'http://localhost:3000')
      .set('X-CSRF-Token', csrf.body.token as string).send({ name: 'Ada' }).expect(200);
    expect(updated.body.profileComplete).toBe(true);
    await agent.post('/v1/auth/logout').set('Origin', 'http://localhost:3000')
      .set('X-CSRF-Token', csrf.body.token as string).expect(204);
    await agent.get('/v1/me').expect(401);
  });

  it('rejects a callback copied into a different browser without consuming the valid flow', async () => {
    const agent = request.agent(app);
    const flow = await begin(agent);
    const rejected = await request(app).get(flow.callback).expect(302);
    expect(rejected.headers.location).toContain('AUTH_CHALLENGE_INVALID');
    expect(fetchMock).not.toHaveBeenCalled();
    await agent.get(flow.callback).expect(302);
    await agent.get('/v1/me').expect(200);
  });

  it('permits only one concurrent use of a callback', async () => {
    const agent = request.agent(app);
    const flow = await begin(agent);
    const results = await Promise.all([agent.get(flow.callback), agent.get(flow.callback)]);
    expect(results.filter((response) => response.headers.location?.endsWith('/dashboard'))).toHaveLength(1);
    expect(results.filter((response) => response.headers.location?.includes('AUTH_CHALLENGE_INVALID'))).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2); // one token exchange and one signing-key lookup
  });

  it('rejects expired state before contacting Google', async () => {
    const agent = request.agent(app);
    const flow = await begin(agent);
    await db.update(oauthStates).set({ expiresAt: new Date(0) }).where(eq(oauthStates.stateHash, keyedHash('oauth-state', flow.state)));
    const res = await agent.get(flow.callback).expect(302);
    expect(res.headers.location).toContain('AUTH_CHALLENGE_INVALID');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not automatically link a new Google subject to a matching email', async () => {
    const existing = await createUser({ emailVerifiedAt: new Date() });
    const agent = request.agent(app);
    const flow = await begin(agent, { identity: { subject: uuidv7(), email: existing.email } });
    const res = await agent.get(flow.callback).expect(302);
    expect(res.headers.location).toContain('ACCOUNT_LINK_REQUIRED');
    await agent.get('/v1/me').expect(401);
    expect(await db.select().from(authAccounts).where(eq(authAccounts.providerAccountId, flow.identity.subject))).toHaveLength(0);
  });

  it('serializes concurrent first logins for one Google subject', async () => {
    const identity = { subject: uuidv7(), email: `${uuidv7()}@example.com` };
    const a = request.agent(app), b = request.agent(app);
    const [first, second] = await Promise.all([begin(a, { identity }), begin(b, { identity })]);
    const results = await Promise.all([a.get(first.callback), b.get(second.callback)]);
    expect(results.every((response) => response.headers.location?.endsWith('/dashboard'))).toBe(true);
    expect(await db.select().from(users).where(eq(users.emailNormalized, identity.email))).toHaveLength(1);
    expect(await db.select().from(authAccounts).where(eq(authAccounts.providerAccountId, identity.subject))).toHaveLength(1);
  });

  it('blocks a suspended linked account without creating another session', async () => {
    const user = await createUser({ status: 'SUSPENDED' });
    const subject = uuidv7();
    await db.insert(authAccounts).values({ userId: user.id, provider: 'GOOGLE', providerAccountId: subject });
    const agent = request.agent(app);
    const flow = await begin(agent, { identity: { subject, email: user.email } });
    const res = await agent.get(flow.callback).expect(302);
    expect(res.headers.location).toContain('ACCOUNT_INACTIVE');
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, user.id))).toHaveLength(0);
  });

  it('requires an active session and a signed CSRF token to start linking', async () => {
    await request(app).get('/v1/auth/oauth/google/url?intent=LINK').expect(401);
    const headers = await loginHeaders((await createUser()).id);
    await request(app).get('/v1/auth/oauth/google/url?intent=LINK').set('Cookie', headers.Cookie).expect(403);
  });

  it('links an owned Google subject to the signed-in user without replacing the session', async () => {
    const user = await createUser();
    const headers = await loginHeaders(user.id);
    const agent = request.agent(app);
    const flow = await begin(agent, { headers, intent: 'LINK' });
    const res = await agent.get(flow.callback).expect(302);
    expect(res.headers.location).toContain('/dashboard');
    const [linked] = await db.select().from(authAccounts).where(eq(authAccounts.providerAccountId, flow.identity.subject));
    expect(linked!.userId).toBe(user.id);
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, user.id))).toHaveLength(1);
  });

  it('rejects linking if the initiating session was revoked', async () => {
    const user = await createUser();
    const agent = request.agent(app);
    const flow = await begin(agent, { headers: await loginHeaders(user.id), intent: 'LINK' });
    await db.update(authSessions).set({ revokedAt: new Date() }).where(eq(authSessions.userId, user.id));
    const res = await agent.get(flow.callback).expect(302);
    expect(res.headers.location).toContain('UNAUTHENTICATED');
    expect(await db.select().from(authAccounts).where(eq(authAccounts.providerAccountId, flow.identity.subject))).toHaveLength(0);
  });

  it('never moves a Google subject from another user during linking', async () => {
    const owner = await createUser(), caller = await createUser();
    const subject = uuidv7();
    await db.insert(authAccounts).values({ userId: owner.id, provider: 'GOOGLE', providerAccountId: subject });
    const agent = request.agent(app);
    const flow = await begin(agent, { headers: await loginHeaders(caller.id), intent: 'LINK', identity: { subject, email: owner.email } });
    const res = await agent.get(flow.callback).expect(302);
    expect(res.headers.location).toContain('ACCOUNT_LINK_REQUIRED');
    const [account] = await db.select().from(authAccounts).where(eq(authAccounts.providerAccountId, subject));
    expect(account!.userId).toBe(owner.id);
  });

  it('handles upstream errors without creating a user', async () => {
    const agent = request.agent(app);
    const flow = await begin(agent);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'upstream failure' }), { status: 503 }));
    const res = await agent.get(flow.callback).expect(302);
    expect(res.headers.location).toContain('AUTH_PROVIDER_UNAVAILABLE');
    expect(await db.select().from(users).where(eq(users.emailNormalized, flow.identity.email))).toHaveLength(0);
  });

  it('fails clearly when Google credentials are missing', async () => {
    const original = env.GOOGLE_CLIENT_SECRET;
    env.GOOGLE_CLIENT_SECRET = undefined;
    try {
      const res = await request(app).get('/v1/auth/oauth/google/url').expect(503);
      expect(res.body.code).toBe('AUTH_PROVIDER_UNAVAILABLE');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { env.GOOGLE_CLIENT_SECRET = original; }
  });

  it('validates the return-path allowlist and rejects unsupported providers', async () => {
    await request(app).get('/v1/auth/oauth/google/url?returnPath=//evil.example').expect(422);
    await request(app).get('/v1/auth/oauth/google/url?returnPath=/not-allowed').expect(422);
    await request(app).get('/v1/auth/oauth/apple/url').expect(422);
    await request(app).post('/v1/auth/email/request').send({ email: 'person@example.com' }).expect(404);
  });

  it('enforces a shared database quota for concurrent OAuth starts', async () => {
    const limit = config.auth.rateLimits.perIpPerHour;
    config.auth.rateLimits.perIpPerHour = 2;
    try {
      const input = { ip: `rate-test:${uuidv7()}`, operation: 'oauth' as const };
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => enforceAuthRateLimit(db, input)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(rejected).toHaveLength(3);
      for (const result of rejected) if (result.status === 'rejected') expect(result.reason.code).toBe('RATE_LIMITED');
    } finally { config.auth.rateLimits.perIpPerHour = limit; }
  });
});

describe('Google admin provisioning', () => {
  it('promotes an existing Google account without replacing its identity', async () => {
    const user = await createUser();
    const subject = uuidv7();
    await db.insert(authAccounts).values({ userId: user.id, provider: 'GOOGLE', providerAccountId: subject });
    await provisionBootstrapAdmin(db, { email: user.email });
    await provisionBootstrapAdmin(db, { email: user.email });
    const [admin] = await db.select().from(users).where(eq(users.id, user.id));
    expect(admin!.type).toBe('ADMIN');
    expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, user.id))).toHaveLength(1);
  });

  it('requires an explicit verified subject for an unlinked account', async () => {
    const user = await createUser();
    await expect(provisionBootstrapAdmin(db, { email: user.email })).rejects.toThrow('Sign in with Google first');
    const [unchanged] = await db.select().from(users).where(eq(users.id, user.id));
    expect(unchanged!.type).toBe('USER');
    const subject = uuidv7();
    await provisionBootstrapAdmin(db, { email: user.email, googleSubject: subject });
    const [linked] = await db.select().from(authAccounts).where(and(eq(authAccounts.provider, 'GOOGLE'), eq(authAccounts.providerAccountId, subject)));
    expect(linked!.userId).toBe(user.id);
  });

  it('rejects provisioning a Google subject already owned by someone else', async () => {
    const owner = await createUser(), other = await createUser();
    const subject = uuidv7();
    await db.insert(authAccounts).values({ userId: owner.id, provider: 'GOOGLE', providerAccountId: subject });
    await expect(provisionBootstrapAdmin(db, { email: other.email, googleSubject: subject })).rejects.toThrow('already linked');
    const [unchanged] = await db.select().from(users).where(eq(users.id, other.id));
    expect(unchanged!.type).toBe('USER');
  });
});
