import crypto from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { env, isProd } from '../../config/env.js';
import { getDb } from '../../db/client.js';
import { authAccounts, authHandovers, oauthStates, users } from '../../db/schema/index.js';
import type { HandlerContext } from '../../http/route.js';
import { keyedHash } from '../../lib/crypto.js';
import { AppError, notImplemented } from '../../lib/errors.js';
import { normalizeEmail } from '../../lib/normalize.js';
import { createAuthSession } from './session.js';
import { hitRateLimit } from '../../lib/rate-limit.js';

type Context = HandlerContext<any, any, any>;
const browserCookie = 'mg_oauth';
const cookieOptions = { httpOnly: true, secure: isProd, sameSite: 'lax' as const, path: '/' };

/**
 * A same-origin path after URL normalization, or '/'. Normalization matters:
 * `/..//evil.com` becomes `//evil.com`, which browsers read as another host.
 */
function relativePath(raw: string) {
  if (!raw.startsWith('/') || [...raw].some((c) => c === '\\' || c.charCodeAt(0) < 32)) return '/';
  const url = new URL(raw, 'http://same.invalid');
  const path = url.pathname + url.search;
  return url.origin === 'http://same.invalid' && !path.startsWith('//') ? path : '/';
}

function returnTarget(path = '/') {
  const fallback = env.WEB_ORIGINS[0] ?? 'http://localhost:3000';
  if ([...path].some((c) => c === '\\' || c.charCodeAt(0) < 32) || path.startsWith('//'))
    throw new AppError('VALIDATION_ERROR', 'Invalid returnPath.');
  if (!path.startsWith('/') && !/^https?:\/\//.test(path))
    throw new AppError('VALIDATION_ERROR', 'Invalid returnPath.');
  const url = new URL(path, fallback);
  const origin = env.WEB_ORIGINS.find((o) => new URL(o).origin === url.origin);
  if (!origin) throw new AppError('FORBIDDEN', 'Return URL origin is not allowed.');
  let finalPath = relativePath(url.pathname + url.search);
  // The staff app passes its own handover route (https://<admin>/auth/callback?returnPath=/today).
  // The token is always delivered to /auth/callback on that origin, so keep only the inner path.
  if (url.pathname === '/auth/callback') {
    finalPath = relativePath(url.searchParams.get('returnPath') ?? '/');
    if (finalPath.startsWith('/auth/callback')) finalPath = '/';
  }
  if (finalPath === '/')
    finalPath = url.origin === new URL(fallback).origin ? '/dashboard' : '/desk';
  return { origin: new URL(origin).origin, finalPath };
}

function googleAuthorizeUrl(state: string, verifier: string) {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  for (const [key, value] of Object.entries({
    client_id: env.GOOGLE_CLIENT_ID!,
    redirect_uri: `${env.API_URL}/v1/auth/oauth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }))
    url.searchParams.set(key, value);
  return url.toString();
}

export async function startGoogle(ctx: Context) {
  if (ctx.params.provider !== 'google') throw notImplemented('Apple sign-in');
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET)
    throw new AppError('INTERNAL_ERROR', 'Google OAuth is not configured.');
  if (ctx.query.intent === 'LINK' && !ctx.auth)
    throw new AppError('UNAUTHENTICATED', 'Sign in before linking an account.');
  if (ctx.auth && ctx.auth.user.status !== 'ACTIVE')
    throw new AppError('ACCOUNT_INACTIVE', 'Account is inactive.');
  const path = ctx.query.returnPath ?? '/';
  returnTarget(path);
  const state = crypto.randomBytes(32).toString('base64url');
  await getDb()
    .insert(oauthStates)
    .values({
      stateHash: keyedHash('oauth-state', state),
      provider: 'GOOGLE',
      intent: ctx.query.intent,
      userId: ctx.query.intent === 'LINK' ? ctx.auth!.user.id : null,
      codeVerifier: crypto.randomBytes(32).toString('base64url'),
      handoverChallenge: ctx.query.handoverChallenge,
      returnPath: path,
      expiresAt: new Date(Date.now() + 10 * 60_000),
    });
  // The apps call this through their own /api proxy, but Google returns to API_URL. A cookie set
  // here would land on the app's origin and never reach the callback, so the browser first
  // passes through API_URL, which binds the state to a cookie on the callback's origin.
  const url = new URL(`${env.API_URL}/v1/auth/oauth/google/authorize`);
  url.searchParams.set('state', state);
  return { url: url.toString() };
}

/** Top-level navigation on API_URL: bind the state to this browser, then go to Google. */
export async function authorizeGoogle(ctx: Context) {
  if (ctx.params.provider !== 'google') throw notImplemented('Apple sign-in');
  const binding = crypto.randomBytes(32).toString('base64url');
  // Binds once: a state link handed to another browser cannot be re-bound.
  const [state] = ctx.query.state
    ? await getDb()
        .update(oauthStates)
        .set({ nonce: keyedHash('oauth-browser', binding) })
        .where(
          and(
            eq(oauthStates.stateHash, keyedHash('oauth-state', ctx.query.state)),
            eq(oauthStates.provider, 'GOOGLE'),
            isNull(oauthStates.nonce),
            isNull(oauthStates.consumedAt),
            gt(oauthStates.expiresAt, new Date()),
          ),
        )
        .returning()
    : [];
  ctx.res.setHeader('Cache-Control', 'no-store');
  ctx.res.setHeader('Referrer-Policy', 'no-referrer');
  if (!state || !env.GOOGLE_CLIENT_ID) {
    const target = returnTarget(state?.returnPath);
    const path = target.origin === new URL(env.WEB_ORIGINS[0]!).origin ? '/sign-in' : '/login';
    const code = state ? 'oauth_not_configured' : 'invalid_state';
    return ctx.res.redirect(`${target.origin}${path}?error=${code}`);
  }
  ctx.res.cookie(browserCookie, binding, {
    ...cookieOptions,
    maxAge: Math.max(0, state.expiresAt.getTime() - Date.now()),
  });
  ctx.res.redirect(googleAuthorizeUrl(ctx.query.state!, state.codeVerifier!));
}

const UserInfo = z.object({
  id: z.string().min(1),
  email: z.email(),
  verified_email: z.literal(true),
  name: z.string().trim().max(120).optional(),
});

export async function completeGoogle(ctx: Context) {
  if (ctx.params.provider !== 'google') throw notImplemented('Apple sign-in');
  let target = returnTarget();
  const errorRedirect = (code: string) => {
    const path = target.origin === new URL(env.WEB_ORIGINS[0]!).origin ? '/sign-in' : '/login';
    ctx.res.redirect(`${target.origin}${path}?error=${encodeURIComponent(code)}`);
  };
  const binding = ctx.req.cookies?.[browserCookie];
  if (!ctx.query.state || typeof binding !== 'string') return errorRedirect('invalid_state');
  // One atomic update prevents concurrent callbacks from exchanging the same state twice.
  const [state] = await getDb()
    .update(oauthStates)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(oauthStates.stateHash, keyedHash('oauth-state', ctx.query.state)),
        eq(oauthStates.provider, 'GOOGLE'),
        eq(oauthStates.nonce, keyedHash('oauth-browser', binding)),
        isNull(oauthStates.consumedAt),
        gt(oauthStates.expiresAt, new Date()),
      ),
    )
    .returning();
  if (!state) return errorRedirect('invalid_state');
  ctx.res.clearCookie(browserCookie, cookieOptions);
  target = returnTarget(state.returnPath);
  // States from before handover codes have no challenge to bind the code to.
  if (!state.handoverChallenge) return errorRedirect('invalid_state');
  const challenge = state.handoverChallenge;
  if (ctx.query.error || !ctx.query.code) return errorRedirect(ctx.query.error ?? 'oauth_failed');
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET)
    return errorRedirect('oauth_not_configured');
  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        code: ctx.query.code,
        grant_type: 'authorization_code',
        redirect_uri: `${env.API_URL}/v1/auth/oauth/google/callback`,
        code_verifier: state.codeVerifier!,
      }),
    });
    if (!tokenResponse.ok) return errorRedirect('token_exchange_failed');
    const tokens = z.object({ access_token: z.string().min(1) }).parse(await tokenResponse.json());
    const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!response.ok) return errorRedirect('userinfo_failed');
    const info = UserInfo.parse(await response.json());
    const email = normalizeEmail(info.email);
    const handover = await getDb().transaction(async (tx) => {
      // Serialize identity creation/linking; the user and its handover code commit together.
      for (const lock of [`google:${info.id}`, `email:${email}`].sort()) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
      }
      const [account] = await tx
        .select()
        .from(authAccounts)
        .where(
          and(eq(authAccounts.provider, 'GOOGLE'), eq(authAccounts.providerAccountId, info.id)),
        );
      const [existing] = await tx
        .select()
        .from(users)
        .where(account ? eq(users.id, account.userId) : eq(users.emailNormalized, email))
        .for('update');
      // LINK: the account that started the flow (signed in at getOAuthURL, recorded on the state,
      // and bound to this browser) must be the one the verified Google identity belongs to.
      const [linking] =
        state.intent === 'LINK' && state.userId
          ? await tx.select().from(users).where(eq(users.id, state.userId))
          : [];
      if (
        state.intent === 'LINK' &&
        (!linking ||
          normalizeEmail(linking.email) !== email ||
          (account && account.userId !== state.userId))
      ) {
        throw new AppError(
          'ACCOUNT_LINK_REQUIRED',
          'The verified identity must belong to the signed-in account.',
        );
      }
      const isBootstrapAdmin =
        !!env.BOOTSTRAP_ADMIN_EMAIL && email === normalizeEmail(env.BOOTSTRAP_ADMIN_EMAIL);
      let user = existing;
      if (!user)
        [user] = await tx
          .insert(users)
          .values({
            email: info.email,
            emailNormalized: email,
            emailVerifiedAt: new Date(),
            name: info.name || (isBootstrapAdmin ? (env.BOOTSTRAP_ADMIN_NAME ?? 'Admin') : null),
            type: isBootstrapAdmin ? 'ADMIN' : 'USER',
          })
          .returning();
      if (user!.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'Account is inactive.');
      // BOOTSTRAP_ADMIN_EMAIL is always staff, matched on the verified Google email.
      if (isBootstrapAdmin && user!.type !== 'ADMIN' && user!.emailNormalized === email) {
        await tx.update(users).set({ type: 'ADMIN' }).where(eq(users.id, user!.id));
      }
      if (!user!.emailVerifiedAt && user!.emailNormalized === email) {
        await tx.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, user!.id));
      }
      if (!account)
        await tx
          .insert(authAccounts)
          .values({ userId: user!.id, provider: 'GOOGLE', providerAccountId: info.id });
      // No session yet: the app's server exchanges this one-time code, with the verifier only
      // the starting browser holds, at POST /v1/auth/handover. No token ever goes in a URL.
      const code = crypto.randomBytes(32).toString('base64url');
      await tx.insert(authHandovers).values({
        codeHash: keyedHash('auth-handover', code),
        userId: user!.id,
        challenge,
        expiresAt: new Date(Date.now() + HANDOVER_TTL_MS),
      });
      return code;
    });
    const callback = new URL('/auth/callback', target.origin);
    callback.searchParams.set('code', handover);
    callback.searchParams.set('returnPath', target.finalPath);
    ctx.res.setHeader('Cache-Control', 'no-store');
    ctx.res.setHeader('Referrer-Policy', 'no-referrer');
    ctx.res.redirect(callback.toString());
  } catch (error) {
    return errorRedirect(error instanceof AppError ? error.code.toLowerCase() : 'oauth_failed');
  }
}

export const HANDOVER_TTL_MS = 2 * 60_000;
/** Wrong verifiers allowed per code before it is burned. */
const HANDOVER_MAX_ATTEMPTS = 5;
/** Exchanges per caller IP and window. Generous: an app server signs in many people. */
export const handoverLimits = { perIp: 300, windowMs: 10 * 60_000 };

const handoverInvalid = () =>
  new AppError('AUTH_CHALLENGE_INVALID', 'This sign-in link is invalid or has expired.');

/**
 * POST /v1/auth/handover, called by the app's server. Consumes the code once, only with the
 * verifier whose SHA-256 is the challenge from getOAuthURL, and only for an ACTIVE user; then
 * creates the session. Every failure is the same AUTH_CHALLENGE_INVALID.
 */
export async function exchangeHandover(ctx: Context) {
  // The apps call from their servers, so one IP carries many users; this only caps floods.
  await hitRateLimit(
    getDb(),
    `auth-handover:${ctx.req.ip ?? 'unknown'}`,
    handoverLimits.perIp,
    handoverLimits.windowMs,
  );
  const { code, verifier } = ctx.body as { code: string; verifier: string };
  const result = await getDb().transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(authHandovers)
      .where(
        and(
          eq(authHandovers.codeHash, keyedHash('auth-handover', code)),
          isNull(authHandovers.consumedAt),
          gt(authHandovers.expiresAt, new Date()),
        ),
      )
      .for('update');
    if (!row) return null;
    const expected = Buffer.from(row.challenge);
    const actual = Buffer.from(crypto.createHash('sha256').update(verifier).digest('base64url'));
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      const attempts = row.attempts + 1;
      await tx
        .update(authHandovers)
        .set({
          attempts,
          ...(attempts >= HANDOVER_MAX_ATTEMPTS ? { consumedAt: new Date() } : {}),
        })
        .where(eq(authHandovers.id, row.id));
      return null;
    }
    await tx
      .update(authHandovers)
      .set({ consumedAt: new Date() })
      .where(eq(authHandovers.id, row.id));
    const [user] = await tx.select().from(users).where(eq(users.id, row.userId));
    if (user?.status !== 'ACTIVE') return null;
    const session = await createAuthSession(tx, user.id);
    return { token: session.token, expiresAt: session.expiresAt.toISOString() };
  });
  if (!result) throw handoverInvalid();
  ctx.res.setHeader('Cache-Control', 'no-store');
  return result;
}
