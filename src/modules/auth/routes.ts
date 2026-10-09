import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { setCsrfCookie } from './csrf.js';
import { clearGoogleOAuthCookie, completeGoogleOAuth, startGoogleOAuth } from './google.js';
import { ClaimInvitationBody, CsrfToken, OAuthCallbackQuery, OAuthProviderParams, OAuthUrl, OAuthUrlQuery } from './schemas.js';
import { clearSessionCookie, revokeAuthSession, setSessionCookie, SESSION_COOKIE } from './session.js';

export function registerAuthRoutes(api: ApiRouter) {
  api.route({
    method: 'post', path: '/auth/invitations/claim', operationId: 'claimCustomerInvitation',
    summary: 'Start verified Google sign-in for a customer invitation',
    description: 'The invitation token alone cannot sign in. The callback also requires a verified Google email matching the invitation. Send the token in the JSON body after opening the invitation in the web app.',
    tags: ['Auth'], auth: 'public', body: ClaimInvitationBody,
    response: { status: 200, description: 'Google authorization URL', schema: OAuthUrl },
    errors: ['AUTH_CHALLENGE_INVALID', 'ACCOUNT_INACTIVE', 'INVALID_STATE', 'FORBIDDEN', 'RATE_LIMITED', 'AUTH_PROVIDER_UNAVAILABLE'],
    handler: async ({ body, auth, req, res }) => {
      if (!env.WEB_ORIGINS.includes(req.get('origin') ?? '')) throw new AppError('FORBIDDEN', 'Start invitation claims from the configured web app.');
      return startGoogleOAuth(getDb(), { intent: 'LOGIN', invitationToken: body.token, returnPath: body.returnPath, auth, req, res });
    },
  });
  api.route({
    method: 'get', path: '/auth/oauth/:provider/url', operationId: 'getOAuthURL',
    summary: 'Start Google sign-in or explicit account linking',
    description: 'Uses single-use state, PKCE and a browser-bound callback cookie. LINK requires an active session and X-CSRF-Token.',
    tags: ['Auth'], auth: 'public', params: OAuthProviderParams, query: OAuthUrlQuery,
    response: { status: 200, description: 'Provider authorization URL', schema: OAuthUrl },
    errors: ['UNAUTHENTICATED', 'ACCOUNT_INACTIVE', 'FORBIDDEN', 'RATE_LIMITED', 'AUTH_PROVIDER_UNAVAILABLE'],
    handler: async ({ query, auth, req, res }) => startGoogleOAuth(getDb(), { ...query, auth, req, res }),
  });

  api.route({
    method: 'get', path: '/auth/oauth/:provider/callback', operationId: 'completeOAuth',
    summary: 'Complete Google sign-in',
    description: 'Verifies the ID-token signature, issuer, audience, nonce and verified email. Matching email addresses never automatically link accounts. Errors redirect to /login?error=<code>.',
    tags: ['Auth'], auth: 'public', params: OAuthProviderParams, query: OAuthCallbackQuery,
    response: { status: 302, description: 'Redirect to the web app', headers: { Location: 'Web app URL' } },
    errors: ['AUTH_CHALLENGE_INVALID', 'ACCOUNT_LINK_REQUIRED', 'ACCOUNT_INACTIVE', 'UNAUTHENTICATED', 'AUTH_PROVIDER_UNAVAILABLE'],
    handler: async ({ query, req, res, requestId }) => {
      res.set('Cache-Control', 'no-store');
      let destination: URL;
      try {
        const result = await completeGoogleOAuth(getDb(), { ...query, req });
        if (result.session) setSessionCookie(res, result.session.token, result.session.expiresAt);
        destination = new URL(result.returnPath, env.WEB_ORIGINS[0]);
      } catch (error) {
        const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
        if (!(error instanceof AppError)) logger.error({ provider: 'google', requestId }, 'Google OAuth completion failed');
        destination = new URL('/login', env.WEB_ORIGINS[0]);
        destination.searchParams.set('error', code);
      }
      // Clear the callback cookie before redirect() sends the response headers.
      if (query.state) clearGoogleOAuthCookie(res, query.state);
      res.redirect(destination.toString());
    },
  });

  api.route({
    method: 'get', path: '/auth/csrf', operationId: 'getCsrfToken',
    summary: 'Get the token required for cookie-authenticated writes',
    description: 'Sets the CSRF cookie and returns its session-bound value. Send it as X-CSRF-Token on writes and when starting account linking.',
    tags: ['Auth'], auth: 'user',
    response: { status: 200, description: 'CSRF token', schema: CsrfToken },
    handler: async ({ req, res }) => {
      res.set('Cache-Control', 'no-store');
      return { token: setCsrfCookie(res, req.cookies[SESSION_COOKIE] as string) };
    },
  });

  api.route({
    method: 'post', path: '/auth/logout', operationId: 'logout', summary: 'Revoke the current session',
    tags: ['Auth'], auth: 'user', response: { status: 204, description: 'Signed out; cookies cleared' },
    handler: async ({ auth, res }) => {
      await revokeAuthSession(getDb(), auth!.sessionId);
      clearSessionCookie(res);
    },
  });
}
