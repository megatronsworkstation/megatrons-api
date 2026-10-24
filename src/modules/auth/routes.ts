import { z } from 'zod';
import { confirmEmailChange } from '../admin/user-service.js';
import { authorizeGoogle, completeGoogle, exchangeHandover, startGoogle } from './google.js';
import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import {
  HandoverBody,
  HandoverResult,
  OAuthCallbackQuery,
  OAuthProviderParams,
  OAuthUrl,
  OAuthUrlQuery,
} from './schemas.js';
import { clearSessionCookie, revokeAuthSession } from './session.js';

export function registerAuthRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/auth/oauth/:provider/url',
    operationId: 'getOAuthURL',
    summary: 'Start Google sign-in',
    description:
      'Generates the Google OAuth URL with state and PKCE. `handoverChallenge` is required: the sign-in ends with a one-time code that only the verifier behind it can exchange (POST /v1/auth/handover).',
    tags: ['Auth'],
    auth: 'public',
    params: OAuthProviderParams,
    query: OAuthUrlQuery,
    response: { status: 200, description: 'Provider authorization URL', schema: OAuthUrl },
    errors: ['UNAUTHENTICATED'],
    handler: startGoogle,
  });

  api.route({
    method: 'get',
    path: '/auth/oauth/:provider/authorize',
    operationId: 'authorizeOAuth',
    summary: 'Bind sign-in to this browser, then redirect to Google',
    description:
      'The `url` from getOAuthURL points here. Opened as a top-level navigation on API_URL, it sets a short-lived cookie on the same origin as the callback and redirects to Google. Each state binds once.',
    tags: ['Auth'],
    auth: 'public',
    params: OAuthProviderParams,
    query: z.object({ state: z.string().max(512).optional() }),
    response: {
      status: 302,
      description: 'Redirect to Google, or to the web app sign-in page with `error`',
      headers: { Location: 'Google authorization URL' },
    },
    handler: authorizeGoogle,
  });

  api.route({
    method: 'get',
    path: '/auth/oauth/:provider/callback',
    operationId: 'completeOAuth',
    summary: 'OAuth redirect target (Google)',
    description:
      'Handles the Google OAuth callback and redirects to `<app>/auth/callback?code=<one-time code>&returnPath=…`. No session token is put in any URL; the app exchanges the code at POST /v1/auth/handover. Errors redirect to the app’s sign-in page with `error`.',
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
    handler: completeGoogle,
  });

  api.route({
    method: 'post',
    path: '/auth/handover',
    operationId: 'exchangeAuthHandover',
    summary: 'Exchange a sign-in handover code for a session (app servers)',
    description: [
      'After Google sign-in the browser lands on `<app>/auth/callback?code=…&returnPath=…`. The app’s server posts that `code` with the `verifier` whose base64url(SHA-256) it sent as `handoverChallenge` to getOAuthURL, and sets the returned token as its own session cookie.',
      'A code works once, for two minutes, with that verifier only (five wrong tries burn it), and only while the user is active. Every failure is the same 400 AUTH_CHALLENGE_INVALID. No cookie is set; call it server-side, without an Origin header.',
    ].join('\n\n'),
    tags: ['Auth'],
    auth: 'public',
    body: HandoverBody,
    response: { status: 200, description: 'Session created', schema: HandoverResult },
    errors: ['AUTH_CHALLENGE_INVALID', 'RATE_LIMITED'],
    handler: exchangeHandover,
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
  api.route({
    method: 'post',
    path: '/auth/email-change/confirm',
    operationId: 'confirmEmailChange',
    summary: 'Verify a pending email change',
    tags: ['Auth'],
    auth: 'public',
    body: z.object({ token: z.string().min(20).max(200) }),
    response: {
      status: 200,
      description: 'Email verified; previous logins revoked',
      schema: z.object({ accepted: z.literal(true) }),
    },
    errors: ['AUTH_CHALLENGE_INVALID', 'INVALID_STATE'],
    handler: async ({ body }) => confirmEmailChange(body.token),
  });
}
