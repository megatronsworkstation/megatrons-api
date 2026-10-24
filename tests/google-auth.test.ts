import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app.js';
import { env } from '../src/config/env.js';
import { closeDb, getDb } from '../src/db/client.js';
import {
  authAccounts,
  authHandovers,
  authSessions,
  oauthStates,
  users,
} from '../src/db/schema/index.js';
import { keyedHash } from '../src/lib/crypto.js';
import { handoverLimits } from '../src/modules/auth/google.js';
import { createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  env.GOOGLE_CLIENT_ID = 'google-test-id';
  env.GOOGLE_CLIENT_SECRET = 'google-test-secret';
  fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: 'test-access-token' }))
    .mockResolvedValueOnce(
      Response.json({
        id: crypto.randomUUID(),
        email: `${crypto.randomUUID()}@test.local`,
        verified_email: true,
      }),
    );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  env.GOOGLE_CLIENT_ID = undefined;
  env.GOOGLE_CLIENT_SECRET = undefined;
});
afterAll(closeDb);
const cookiesOf = (res: request.Response) =>
  (res.headers['set-cookie'] as unknown as string[] | undefined)
    ?.map((c) => c.split(';')[0])
    .join('; ') ?? '';
/** What each app does: a verifier kept in its own httpOnly cookie, and its SHA-256 challenge. */
function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}
/** getOAuthURL, then the browser's top-level hop through API_URL that binds the state. */
async function start(query = {}, headers = {}) {
  const { verifier, challenge } = pkce();
  const res = await request(app)
    .get('/v1/auth/oauth/google/url')
    .set(headers)
    .query({ handoverChallenge: challenge, ...query })
    .expect(200);
  const hop = new URL(res.body.url);
  expect(hop.origin + hop.pathname).toBe(`${env.API_URL}/v1/auth/oauth/google/authorize`);
  const bound = await request(app)
    .get(hop.pathname + hop.search)
    .expect(302);
  const google = new URL(bound.headers.location!);
  expect(google.origin).toBe('https://accounts.google.com');
  return {
    state: google.searchParams.get('state')!,
    hop: hop.pathname + hop.search,
    urlCookie: cookiesOf(res),
    cookie: cookiesOf(bound),
    verifier,
  };
}
/** The app's server exchanging the callback's code (no cookie, no Origin). */
const handover = (code: string | null, verifier: string) =>
  request(app).post('/v1/auth/handover').send({ code, verifier });
async function handoverRow(res: request.Response) {
  const code = new URL(res.headers.location!).searchParams.get('code')!;
  const [row] = await db
    .select()
    .from(authHandovers)
    .where(eq(authHandovers.codeHash, keyedHash('auth-handover', code)));
  return row!;
}
async function sessionToken(res: request.Response, verifier: string) {
  const code = new URL(res.headers.location!).searchParams.get('code');
  const exchanged = await handover(code, verifier).expect(200);
  expect(exchanged.headers['set-cookie']).toBeUndefined();
  return exchanged.body.token as string;
}
function callback(state: string, cookie: string) {
  const req = request(app)
    .get('/v1/auth/oauth/google/callback')
    .query({ state, code: 'test-code' });
  if (cookie) req.set('Cookie', cookie);
  return req;
}

describe('Google callback using mocked provider responses', () => {
  it('hands the app a one-time code, never a session token, and returns a profile', async () => {
    const flow = await start({ returnPath: 'http://localhost:3000/plans' });
    const res = await callback(flow.state, flow.cookie).expect(302);
    const target = new URL(res.headers.location!);
    expect(target.origin).toBe('http://localhost:3000');
    expect(target.pathname).toBe('/auth/callback');
    expect([...target.searchParams.keys()].sort()).toEqual(['code', 'returnPath']);
    expect(target.searchParams.get('returnPath')).toBe('/plans');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    // No session exists until the exchange, and none is set as a cookie on the API origin.
    expect(cookiesOf(res)).not.toMatch(/mg_session/);
    const userId = (await handoverRow(res)).userId;
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, userId))).toEqual([]);
    const token = await sessionToken(res, flow.verifier);
    expect(res.headers.location).not.toContain(token);
    expect(
      await db.select().from(authSessions).where(eq(authSessions.userId, userId)),
    ).toHaveLength(1);
    const me = await request(app).get('/v1/me').set('Cookie', `mg_session=${token}`).expect(200);
    expect(me.body).toMatchObject({
      role: 'USER',
      profileComplete: false,
      linkedProviders: ['GOOGLE'],
    });
    expect(fetchMock.mock.calls[0]![1].body.get('code_verifier')).toBeTruthy();
  });

  it('claims an admin-created customer with verified Google email without creating another account', async () => {
    const user = await createUser({ emailVerifiedAt: null });
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
      .mockResolvedValueOnce(
        Response.json({ id: crypto.randomUUID(), email: user.email, verified_email: true }),
      );
    const flow = await start();
    const result = await callback(flow.state, flow.cookie).expect(302);
    const token = await sessionToken(result, flow.verifier);
    const me = await request(app).get('/v1/me').set('Cookie', `mg_session=${token}`).expect(200);
    expect(me.body).toMatchObject({
      id: user.id,
      role: 'USER',
      emailVerifiedAt: expect.any(String),
      linkedProviders: ['GOOGLE'],
    });
  });

  it('consumes OAuth state once even with simultaneous callbacks', async () => {
    const flow = await start();
    const responses = await Promise.all([
      callback(flow.state, flow.cookie),
      callback(flow.state, flow.cookie),
    ]);
    const successes = responses.filter(
      (r) => new URL(r.headers.location!).pathname === '/auth/callback',
    );
    expect(successes).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sets no cookie through the app proxy and binds each state on API_URL once', async () => {
    const flow = await start();
    expect(flow.urlCookie).toBe('');
    expect(flow.cookie).toMatch(/^mg_oauth=/);
    const again = await request(app).get(flow.hop).expect(302);
    expect(again.headers.location).toBe('http://localhost:3000/sign-in?error=invalid_state');
    expect(again.headers['set-cookie']).toBeUndefined();
  });

  it('returns the staff app to its own handover route with the inner path', async () => {
    const flow = await start({
      returnPath: 'http://localhost:3001/auth/callback?returnPath=%2Ftoday',
    });
    const res = await callback(flow.state, flow.cookie).expect(302);
    const target = new URL(res.headers.location!);
    expect(target.origin).toBe('http://localhost:3001');
    expect(target.pathname).toBe('/auth/callback');
    expect(target.searchParams.get('returnPath')).toBe('/today');
    expect(target.searchParams.get('code')).toBeTruthy();
    expect(target.searchParams.has('token')).toBe(false);
  });

  it.each([
    ['an unsafe inner path', 'http://localhost:3001/auth/callback?returnPath=%2F%2Fevil.example'],
    ['no inner path', 'http://localhost:3001/auth/callback'],
    [
      'a dot-segment escape',
      'http://localhost:3001/auth/callback?returnPath=%2F..%2F%2Fevil.example',
    ],
    ['a dot-segment escape in the URL itself', 'http://localhost:3001/..//evil.example'],
  ])('sends the staff app to its default page for %s', async (_label, returnPath) => {
    const flow = await start({ returnPath });
    const res = await callback(flow.state, flow.cookie).expect(302);
    expect(new URL(res.headers.location!).searchParams.get('returnPath')).toBe('/desk');
  });

  it('makes BOOTSTRAP_ADMIN_EMAIL staff on first sign-in and on later sign-ins', async () => {
    const email = `${crypto.randomUUID()}@test.local`;
    env.BOOTSTRAP_ADMIN_EMAIL = email;
    try {
      const existing = await createUser({ email, emailNormalized: email });
      fetchMock
        .mockReset()
        .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
        .mockResolvedValueOnce(
          Response.json({ id: crypto.randomUUID(), email, verified_email: true, name: 'Owner' }),
        );
      const flow = await start();
      const res = await callback(flow.state, flow.cookie).expect(302);
      const token = await sessionToken(res, flow.verifier);
      const me = await request(app).get('/v1/me').set('Cookie', `mg_session=${token}`).expect(200);
      expect(me.body).toMatchObject({ id: existing.id, role: 'ADMIN' });
    } finally {
      env.BOOTSTRAP_ADMIN_EMAIL = undefined;
    }
  });

  it('names new customers from their Google profile', async () => {
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
      .mockResolvedValueOnce(
        Response.json({
          id: crypto.randomUUID(),
          email: `${crypto.randomUUID()}@test.local`,
          verified_email: true,
          name: 'Ada Obi',
        }),
      );
    const flow = await start();
    const res = await callback(flow.state, flow.cookie).expect(302);
    const token = await sessionToken(res, flow.verifier);
    const me = await request(app).get('/v1/me').set('Cookie', `mg_session=${token}`).expect(200);
    expect(me.body).toMatchObject({ name: 'Ada Obi', role: 'USER' });
  });

  it('binds the callback to the browser that started it', async () => {
    const flow = await start();
    const res = await callback(flow.state, '').expect(302);
    expect(res.headers.location).toContain('error=invalid_state');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects expired state before reaching Google', async () => {
    const flow = await start();
    await db.update(oauthStates).set({ expiresAt: new Date(0) });
    const res = await callback(flow.state, flow.cookie).expect(302);
    expect(res.headers.location).toContain('error=invalid_state');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([false, undefined])(
    'rejects an unverified provider email (%s)',
    async (verified_email) => {
      fetchMock
        .mockReset()
        .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
        .mockResolvedValueOnce(
          Response.json({
            id: crypto.randomUUID(),
            email: 'unverified@test.local',
            verified_email,
          }),
        );
      const flow = await start();
      const res = await callback(flow.state, flow.cookie).expect(302);
      expect(res.headers.location).toContain('error=');
      expect(res.headers.location).not.toContain('token=');
    },
  );

  it('rejects suspended accounts without issuing another session', async () => {
    const user = await createUser({ status: 'SUSPENDED' });
    const id = crypto.randomUUID();
    await db
      .insert(authAccounts)
      .values({ provider: 'GOOGLE', providerAccountId: id, userId: user.id });
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
      .mockResolvedValueOnce(Response.json({ id, email: user.email, verified_email: true }));
    const flow = await start();
    const res = await callback(flow.state, flow.cookie).expect(302);
    expect(res.headers.location).toContain('error=');
    const sessions = await db.select().from(authSessions).where(eq(authSessions.userId, user.id));
    expect(sessions).toHaveLength(0);
  });

  it('requires authentication to request LINK intent', async () => {
    await request(app)
      .get('/v1/auth/oauth/google/url')
      .query({ intent: 'LINK', handoverChallenge: pkce().challenge })
      .expect(401);
  });

  it('links only the signed-in account to its verified provider identity', async () => {
    const user = await createUser();
    const headers = await loginHeaders(user.id);
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
      .mockResolvedValueOnce(
        Response.json({
          id: crypto.randomUUID(),
          email: 'different@test.local',
          verified_email: true,
        }),
      );
    const flow = await start({ intent: 'LINK' }, headers);
    const res = await callback(flow.state, `${flow.cookie}; ${headers.Cookie}`).expect(302);
    expect(res.headers.location).toContain('error=');
    const accounts = await db.select().from(authAccounts).where(eq(authAccounts.userId, user.id));
    expect(accounts).toHaveLength(0);
  });

  it.each(['https://evil.example/phish', '//evil.example', '/\\evil.example'])(
    'rejects unsafe return path %s',
    async (returnPath) => {
      const res = await request(app)
        .get('/v1/auth/oauth/google/url')
        .query({ returnPath, handoverChallenge: pkce().challenge });
      expect([403, 422]).toContain(res.status);
      expect(Object.keys(res.body.fieldErrors ?? {})).not.toContain('query.handoverChallenge');
    },
  );

  it.each([
    ['missing', undefined],
    ['too short', 'abc'],
    ['not base64url', `${'a'.repeat(42)}=`],
    ['too long', 'a'.repeat(44)],
  ])('rejects a %s handoverChallenge', async (_label, handoverChallenge) => {
    const res = await request(app)
      .get('/v1/auth/oauth/google/url')
      .query(handoverChallenge === undefined ? {} : { handoverChallenge })
      .expect(422);
    expect(Object.keys(res.body.fieldErrors)).toContain('query.handoverChallenge');
  });

  it("refuses another browser's verifier, and burns the code after five tries", async () => {
    const flow = await start();
    const res = await callback(flow.state, flow.cookie).expect(302);
    const code = new URL(res.headers.location!).searchParams.get('code');
    const other = pkce().verifier; // the sender's victim never had this browser's verifier
    for (let i = 0; i < 5; i++) {
      const fail = await handover(code, other).expect(400);
      expect(fail.body).toMatchObject({ code: 'AUTH_CHALLENGE_INVALID' });
      expect(fail.body.details).toBeUndefined();
    }
    await handover(code, flow.verifier).expect(400);
  });

  it('works once: a replay fails', async () => {
    const flow = await start();
    const res = await callback(flow.state, flow.cookie).expect(302);
    const code = new URL(res.headers.location!).searchParams.get('code');
    await handover(code, flow.verifier).expect(200);
    const replay = await handover(code, flow.verifier).expect(400);
    expect(replay.body.code).toBe('AUTH_CHALLENGE_INVALID');
  });

  it('fails for an expired code, an unknown code and an inactive user, all alike', async () => {
    const flow = await start();
    const res = await callback(flow.state, flow.cookie).expect(302);
    const code = new URL(res.headers.location!).searchParams.get('code');
    await db.update(authHandovers).set({ expiresAt: new Date(Date.now() - 1000) });
    const expired = await handover(code, flow.verifier).expect(400);
    const unknown = await handover('not-a-code', flow.verifier).expect(400);
    expect(unknown.body.message).toBe(expired.body.message);

    fetchMock
      .mockReset()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
      .mockResolvedValueOnce(
        Response.json({
          id: crypto.randomUUID(),
          email: `${crypto.randomUUID()}@test.local`,
          verified_email: true,
        }),
      );
    const second = await start();
    const done = await callback(second.state, second.cookie).expect(302);
    const pending = new URL(done.headers.location!).searchParams.get('code');
    await db
      .update(users)
      .set({ status: 'SUSPENDED' })
      .where(eq(users.id, (await handoverRow(done)).userId));
    const inactive = await handover(pending, second.verifier).expect(400);
    expect(inactive.body.message).toBe(expired.body.message);
  });

  it('stores only a hash of the code, bound to the challenge, for two minutes', async () => {
    const flow = await start();
    const res = await callback(flow.state, flow.cookie).expect(302);
    const row = await handoverRow(res);
    const code = new URL(res.headers.location!).searchParams.get('code')!;
    expect(row.codeHash).not.toContain(code);
    expect(row.challenge).toBe(createHash('sha256').update(flow.verifier).digest('base64url'));
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeLessThanOrEqual(121_000);
  });

  it('links Google to the account that started LINK, without an API-origin cookie', async () => {
    const user = await createUser();
    const headers = await loginHeaders(user.id);
    const googleId = crypto.randomUUID();
    fetchMock
      .mockReset()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
      .mockResolvedValueOnce(
        Response.json({ id: googleId, email: user.email, verified_email: true }),
      );
    const flow = await start({ intent: 'LINK' }, headers);
    const res = await callback(flow.state, flow.cookie).expect(302);
    expect(new URL(res.headers.location!).searchParams.get('code')).toBeTruthy();
    const accounts = await db.select().from(authAccounts).where(eq(authAccounts.userId, user.id));
    expect(accounts.map((a) => a.providerAccountId)).toEqual([googleId]);
  });

  it('rate-limits handover attempts per caller', async () => {
    const saved = { ...handoverLimits };
    handoverLimits.perIp = 2;
    handoverLimits.windowMs = 60 * 60_000;
    try {
      const ip = `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
      const tryOnce = () =>
        request(app)
          .post('/v1/auth/handover')
          .set('X-Forwarded-For', ip)
          .send({ code: 'nope', verifier: 'nope' });
      await tryOnce().expect(400);
      await tryOnce().expect(400);
      const limited = await tryOnce().expect(429);
      expect(limited.body.code).toBe('RATE_LIMITED');
    } finally {
      Object.assign(handoverLimits, saved);
    }
  });

  it('lets the cron delete expired handover codes', async () => {
    const flow = await start();
    const res = await callback(flow.state, flow.cookie).expect(302);
    const row = await handoverRow(res);
    await db
      .update(authHandovers)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authHandovers.id, row.id));
    await request(app)
      .get('/v1/internal/cron/run')
      .set('Authorization', 'Bearer test-cron-secret-123')
      .expect(200);
    expect(await db.select().from(authHandovers).where(eq(authHandovers.id, row.id))).toEqual([]);
  });
});
