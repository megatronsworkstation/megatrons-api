import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import {
  OAuthCallbackQuery,
  OAuthProviderParams,
  OAuthUrl,
  OAuthUrlQuery,
} from './schemas.js';
import { clearSessionCookie, revokeAuthSession, createAuthSession, setSessionCookie } from './session.js';
import { authAccounts, oauthStates, users } from '../../db/schema/users.js';
import { normalizeEmail } from '../../lib/normalize.js';
import { eq, and } from 'drizzle-orm';
import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';

export function registerAuthRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/auth/oauth/:provider/url',
    operationId: 'getOAuthURL',
    summary: 'Start Google sign-in',
    description: 'Generates Google OAuth URL with state and PKCE.',
    tags: ['Auth'],
    auth: 'public',
    params: OAuthProviderParams,
    query: OAuthUrlQuery,
    response: { status: 200, description: 'Provider authorization URL', schema: OAuthUrl },
    errors: ['UNAUTHENTICATED'],
    handler: async ({ query, params }) => {
      if (params.provider !== 'google') {
        throw new Error('NOT_IMPLEMENTED');
      }
      const state = crypto.randomUUID();
      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

      const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

      let returnPath = query.returnPath || '/';
      if (returnPath.startsWith('http://') || returnPath.startsWith('https://')) {
        try {
          const u = new URL(returnPath);
          const normalizedOrigin = u.origin.toLowerCase();
          const isAllowed = env.WEB_ORIGINS.some(
            (o) => o.toLowerCase().replace(/\/+$/, '') === normalizedOrigin,
          );
          if (!isAllowed) {
            throw new AppError('FORBIDDEN', `Return URL origin (${u.origin}) is not allowed in WEB_ORIGINS`);
          }
        } catch (e: any) {
          if (e instanceof AppError) throw e;
          throw new AppError('VALIDATION_ERROR', 'Invalid returnPath format');
        }
      }

      await getDb().insert(oauthStates).values({
        stateHash: state,
        provider: 'GOOGLE',
        intent: query.intent || 'LOGIN',
        codeVerifier,
        returnPath,
        expiresAt,
      });

      if (!env.GOOGLE_CLIENT_ID) {
        throw new AppError('INTERNAL_ERROR', 'Google OAuth client ID is not configured');
      }

      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
      url.searchParams.set('redirect_uri', `${env.API_URL}/v1/auth/oauth/google/callback`);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid email profile');
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');

      return { url: url.toString() };
    }
  });

  api.route({
    method: 'get',
    path: '/auth/oauth/:provider/callback',
    operationId: 'completeOAuth',
    summary: 'OAuth redirect target (Google)',
    description: 'Handles the Google OAuth callback.',
    tags: ['Auth'],
    auth: 'public',
    params: OAuthProviderParams,
    query: OAuthCallbackQuery,
    response: {
      status: 302,
      description: 'Redirect to the web app',
      headers: { Location: 'Web app URL' },
    },
    errors: ['AUTH_CHALLENGE_INVALID', 'ACCOUNT_LINK_REQUIRED', 'ACCOUNT_INACTIVE'],
    handler: async ({ query, params, res }) => {
      if (params.provider !== 'google') {
        throw new Error('NOT_IMPLEMENTED');
      }

      const db = getDb();
      const defaultOrigin = env.WEB_ORIGINS[0] ?? 'http://localhost:3000';
      let targetOrigin = defaultOrigin;
      let destinationUrl = defaultOrigin;

      const [oauthState] = query.state
        ? await db.select().from(oauthStates).where(eq(oauthStates.stateHash, query.state))
        : [];

      let finalPath = '/dashboard';
      if (oauthState?.returnPath) {
        if (oauthState.returnPath.startsWith('http://') || oauthState.returnPath.startsWith('https://')) {
          try {
            const u = new URL(oauthState.returnPath);
            const normalizedOrigin = u.origin.toLowerCase();
            const matchingOrigin = env.WEB_ORIGINS.find(
              (o) => o.toLowerCase().replace(/\/+$/, '') === normalizedOrigin,
            );
            if (matchingOrigin) {
              targetOrigin = matchingOrigin;
              finalPath = u.pathname + u.search;
            }
          } catch {
            // fallback
          }
        } else if (oauthState.returnPath.startsWith('/')) {
          finalPath = oauthState.returnPath;
        }
      }
      if (finalPath === '/') {
        finalPath = targetOrigin === defaultOrigin ? '/dashboard' : '/desk';
      }

      const getErrorRedirect = (errorCode: string) => {
        const loginPath = targetOrigin === defaultOrigin ? '/sign-in' : '/login';
        return `${targetOrigin}${loginPath}?error=${encodeURIComponent(errorCode)}`;
      };

      if (query.error || !query.code || !query.state) {
        res.redirect(getErrorRedirect(query.error || 'oauth_failed'));
        return;
      }

      if (!oauthState || oauthState.expiresAt < new Date()) {
        res.redirect(getErrorRedirect('invalid_state'));
        return;
      }

      // Mark consumed
      await db.update(oauthStates).set({ consumedAt: new Date() }).where(eq(oauthStates.id, oauthState.id));

      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
        res.redirect(getErrorRedirect('oauth_not_configured'));
        return;
      }

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          code: query.code,
          grant_type: 'authorization_code',
          redirect_uri: `${env.API_URL}/v1/auth/oauth/google/callback`,
          code_verifier: oauthState.codeVerifier!,
        }),
      });

      if (!tokenRes.ok) {
        console.error('Google token exchange failed', await tokenRes.text());
        res.redirect(getErrorRedirect('token_exchange_failed'));
        return;
      }

      const tokenData = await tokenRes.json() as { access_token: string };
      const access_token = tokenData.access_token;
      
      const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${access_token}` },
      });
      const userInfo = await userInfoRes.json() as { email?: string; id: string; name?: string; picture?: string };
      
      if (!userInfo.email) {
        res.redirect(getErrorRedirect('no_email'));
        return;
      }

      const emailNormalized = normalizeEmail(userInfo.email);
      const googleId = userInfo.id;

      let user: { id: string } | undefined;

      // 1. Look up authAccounts
      const [account] = await db
        .select()
        .from(authAccounts)
        .where(
          and(
            eq(authAccounts.provider, 'GOOGLE'),
            eq(authAccounts.providerAccountId, googleId)
          )
        );

      if (account) {
        user = { id: account.userId };
      } else {
        // 2. Look up user by email
        const [existingUser] = await db.select().from(users).where(eq(users.emailNormalized, emailNormalized));
        
        const isAdminEmail =
          !!env.BOOTSTRAP_ADMIN_EMAIL &&
          emailNormalized === normalizeEmail(env.BOOTSTRAP_ADMIN_EMAIL);

        if (existingUser) {
          user = existingUser;
          if (isAdminEmail && existingUser.type !== 'ADMIN') {
            await db.update(users).set({ type: 'ADMIN' }).where(eq(users.id, user.id));
          }
          // Link account
          await db.insert(authAccounts).values({
            userId: user.id,
            provider: 'GOOGLE',
            providerAccountId: googleId,
          });
        } else {
          // 3. Create new user
          const [newUser] = await db.insert(users).values({
            email: userInfo.email,
            emailNormalized,
            name: userInfo.name || (isAdminEmail ? (env.BOOTSTRAP_ADMIN_NAME ?? 'Admin') : null),
            type: isAdminEmail ? 'ADMIN' : 'USER',
            emailVerifiedAt: new Date(),
          }).returning();
          user = newUser;

          // Link account
          await db.insert(authAccounts).values({
            userId: user!.id,
            provider: 'GOOGLE',
            providerAccountId: googleId,
          });
        }
      }

      if (!user) {
         res.redirect(getErrorRedirect('user_creation_failed'));
         return;
      }

      const { token, expiresAt } = await createAuthSession(db, user.id);
      setSessionCookie(res, token, expiresAt);

      const callbackUrl = new URL('/auth/callback', targetOrigin);
      callbackUrl.searchParams.set('token', token);
      callbackUrl.searchParams.set('returnPath', finalPath);

      res.redirect(callbackUrl.toString());
    }
  });

  api.route({
    method: 'post',
    path: '/auth/logout',
    operationId: 'logout',
    summary: 'Revoke the current session',
    tags: ['Auth'],
    auth: 'user',
    response: { status: 204, description: 'Signed out; cookie cleared' },
    handler: async ({ auth, res }) => {
      await revokeAuthSession(getDb(), auth!.sessionId);
      clearSessionCookie(res);
    },
  });
}
