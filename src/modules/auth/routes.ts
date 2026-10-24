import { z } from 'zod';
import { confirmEmailChange } from '../admin/user-service.js';
import { authorizeGoogle, completeGoogle, startGoogle } from './google.js';
import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { OAuthCallbackQuery, OAuthProviderParams, OAuthUrl, OAuthUrlQuery } from './schemas.js';
import { clearSessionCookie, revokeAuthSession } from './session.js';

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
    handler: completeGoogle,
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
