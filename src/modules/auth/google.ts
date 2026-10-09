import { createHash } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { env, isProd } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import { authAccounts, authSessions, customerInvitations, oauthStates, users } from '../../db/schema/index.js';
import type { AuthContext } from '../../middleware/auth.js';
import { assertCsrf } from '../../middleware/csrf.js';
import { keyedHash, randomToken } from '../../lib/crypto.js';
import { AppError, uniqueViolation } from '../../lib/errors.js';
import { normalizeEmail } from '../../lib/normalize.js';
import { lockAuthIdentity } from './locks.js';
import { SigningKeys, verifyGoogleIdToken } from './oidc.js';
import { enforceAuthRateLimit } from './rate-limit.js';
import { validatedReturnPath } from './return-path.js';
import { createAuthSession } from './session.js';
import { resolveCustomerInvitation } from './invitations.js';
import { emitAdminEvent } from '../admin/events.js';

function credentials() {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new AppError('AUTH_PROVIDER_UNAVAILABLE', 'Google sign-in is not configured.');
  return { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
}

const redirectUri = () => new URL('/v1/auth/oauth/google/callback', env.API_URL).toString();
const bindingCookie = (state: string) => `${isProd ? '__Secure-' : ''}mg_oauth_${keyedHash('oauth-cookie', state).slice(0, 20)}`;
const bindingOptions = (): CookieOptions => ({ httpOnly: true, secure: isProd, sameSite: 'lax', path: '/v1/auth/oauth/google/callback' });

export function clearGoogleOAuthCookie(res: Response, state: string): void {
  res.clearCookie(bindingCookie(state), bindingOptions());
}

export async function startGoogleOAuth(db: Db, input: {
  intent: 'LOGIN' | 'LINK'; returnPath?: string; invitationToken?: string; auth: AuthContext | null; req: Request; res: Response;
}) {
  const { clientId } = credentials();
  const returnPath = validatedReturnPath(input.returnPath);
  if (input.intent === 'LINK') {
    if (!input.auth) throw new AppError('UNAUTHENTICATED', 'Sign in before linking a provider.');
    if (input.auth.user.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'This account is inactive.');
    assertCsrf(input.req);
  }
  await enforceAuthRateLimit(db, { ip: input.req.ip ?? 'unknown', operation: 'oauth' });
  if (input.invitationToken && (input.intent !== 'LOGIN' || input.auth)) {
    throw new AppError('INVALID_STATE', 'Sign out before claiming a customer invitation.');
  }
  const invitation = input.invitationToken ? await resolveCustomerInvitation(db, input.invitationToken) : null;
  const state = randomToken();
  const binding = randomToken();
  const codeVerifier = randomToken();
  const nonce = randomToken();
  const expiresAt = new Date(Math.min(Date.now() + config.auth.oauthStateTtlMinutes * 60_000,
    invitation?.expiresAt.getTime() ?? Infinity));
  await db.insert(oauthStates).values({
    stateHash: keyedHash('oauth-state', state), provider: 'GOOGLE', intent: input.intent,
    userId: invitation?.userId ?? (input.intent === 'LINK' ? input.auth!.user.id : null),
    invitationId: invitation?.id ?? null,
    authSessionId: input.intent === 'LINK' ? input.auth!.sessionId : null,
    browserBindingHash: keyedHash('oauth-browser', binding), codeVerifier, nonce, returnPath, expiresAt,
  });
  input.res.cookie(bindingCookie(state), binding, { ...bindingOptions(), expires: expiresAt });
  input.res.set('Cache-Control', 'no-store');
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri(), response_type: 'code', scope: 'openid email profile',
    state, nonce, code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), code_challenge_method: 'S256',
  }).toString();
  return { url: url.toString() };
}

async function exchangeGoogleCode(code: string, state: typeof oauthStates.$inferSelect) {
  const { clientId, clientSecret } = credentials();
  let idToken: string;
  let keys: z.output<typeof SigningKeys>;
  try {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code',
        redirect_uri: redirectUri(), code_verifier: state.codeVerifier!,
      }), signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error('Token exchange failed');
    idToken = z.object({ id_token: z.string().min(1).max(16_384) }).parse(await response.json()).id_token;
    const keyResponse = await fetch('https://www.googleapis.com/oauth2/v3/certs', { signal: AbortSignal.timeout(10_000) });
    if (!keyResponse.ok) throw new Error('Signing keys unavailable');
    keys = SigningKeys.parse(await keyResponse.json());
  } catch {
    throw new AppError('AUTH_PROVIDER_UNAVAILABLE', 'Google sign-in is temporarily unavailable.');
  }
  return verifyGoogleIdToken(idToken, { clientId, nonce: state.nonce!, keys });
}

export async function completeGoogleOAuth(db: Db, input: {
  state?: string; code?: string; error?: string; req: Request;
}) {
  if (!input.state) throw new AppError('AUTH_CHALLENGE_INVALID', 'Missing OAuth state.');
  const binding: unknown = input.req.cookies?.[bindingCookie(input.state)];
  if (typeof binding !== 'string' || binding.length > 100) throw new AppError('AUTH_CHALLENGE_INVALID', 'OAuth must be completed in the browser that started it.');
  const [state] = await db.update(oauthStates).set({ consumedAt: new Date() }).where(and(
    eq(oauthStates.stateHash, keyedHash('oauth-state', input.state)), eq(oauthStates.provider, 'GOOGLE'),
    eq(oauthStates.browserBindingHash, keyedHash('oauth-browser', binding)),
    isNull(oauthStates.consumedAt), gt(oauthStates.expiresAt, new Date()),
  )).returning();
  if (!state || !state.nonce || !state.codeVerifier || input.error || !input.code) throw new AppError('AUTH_CHALLENGE_INVALID', 'Google sign-in was cancelled or expired.');
  const identity = await exchangeGoogleCode(input.code, state);
  const returnPath = validatedReturnPath(state.returnPath);
  const email = normalizeEmail(identity.email);
  return db.transaction(async (tx) => {
    await lockAuthIdentity(tx, `GOOGLE:${identity.subject}`);
    const [account] = await tx.select().from(authAccounts).where(and(eq(authAccounts.provider, 'GOOGLE'), eq(authAccounts.providerAccountId, identity.subject)));
    let userId: string;
    if (state.invitationId) {
      if (state.intent !== 'LOGIN' || !state.userId) throw new AppError('AUTH_CHALLENGE_INVALID', 'Invalid invitation sign-in state.');
      await lockAuthIdentity(tx, `email:${email}`);
      const [customer] = await tx.select().from(users).where(eq(users.id, state.userId)).for('no key update');
      const [invitation] = await tx.select().from(customerInvitations).where(eq(customerInvitations.id, state.invitationId)).for('update');
      if (!customer || customer.type !== 'USER' || !invitation || invitation.userId !== customer.id
        || invitation.claimedAt || invitation.revokedAt || invitation.expiresAt <= new Date()
        || invitation.emailNormalized !== customer.emailNormalized || invitation.emailNormalized !== email) {
        throw new AppError('AUTH_CHALLENGE_INVALID', 'The invitation is invalid, expired or belongs to a different Google email.');
      }
      if (customer.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'This customer account is inactive.');
      const [linked] = await tx.select().from(authAccounts).where(and(eq(authAccounts.userId, customer.id), eq(authAccounts.provider, 'GOOGLE'))).limit(1);
      if ((account && account.userId !== customer.id) || (linked && linked.providerAccountId !== identity.subject)) {
        throw new AppError('ACCOUNT_LINK_REQUIRED', 'This identity is already linked. Sign in to the existing account.');
      }
      await tx.update(customerInvitations).set({ claimedAt: new Date() }).where(eq(customerInvitations.id, invitation.id));
      await tx.update(users).set({ emailVerifiedAt: customer.emailVerifiedAt ?? new Date() }).where(eq(users.id, customer.id));
      userId = customer.id;
    } else if (state.intent === 'LINK') {
      if (!state.userId || !state.authSessionId) throw new AppError('AUTH_CHALLENGE_INVALID', 'Invalid account-link request.');
      const [user] = await tx.select().from(users).where(eq(users.id, state.userId)).for('no key update');
      if (!user || user.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'This account is inactive.');
      const [session] = await tx.select().from(authSessions).where(and(
        eq(authSessions.id, state.authSessionId), eq(authSessions.userId, user.id),
        isNull(authSessions.revokedAt), gt(authSessions.expiresAt, new Date()),
      )).for('update');
      if (!session) throw new AppError('UNAUTHENTICATED', 'The session that requested this link has ended.');
      if (account && account.userId !== user.id) throw new AppError('ACCOUNT_LINK_REQUIRED', 'This Google identity is linked to another account.');
      userId = user.id;
    } else if (account) {
      userId = account.userId;
    } else {
      await lockAuthIdentity(tx, `email:${email}`);
      const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.emailNormalized, email));
      if (existing) throw new AppError('ACCOUNT_LINK_REQUIRED', 'Use your customer invitation, or sign in to link Google explicitly.');
      const [user] = await tx.insert(users).values({ email: identity.email, emailNormalized: email, emailVerifiedAt: new Date() }).returning({ id: users.id });
      userId = user!.id;
    }
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('no key update');
    if (!user || user.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'This account is inactive.');
    if (!account) await tx.insert(authAccounts).values({ userId, provider: 'GOOGLE', providerAccountId: identity.subject });
    const session = state.intent === 'LOGIN' ? await createAuthSession(tx, userId, {
      ip: input.req.ip, userAgent: input.req.get('user-agent'),
    }) : null;
    if (state.invitationId) await emitAdminEvent(tx, 'USER_UPDATED', { userId, invitationId: state.invitationId, googleLinked: true });
    return { returnPath, session };
  }).catch((error: unknown) => {
    if (uniqueViolation(error) !== undefined) throw new AppError('ACCOUNT_LINK_REQUIRED', 'This identity or email is already associated with an account.');
    throw error;
  });
}
