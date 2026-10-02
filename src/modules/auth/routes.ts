import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { ChallengeAck } from '../me/schemas.js';
import {
  AppleCallbackBody,
  AuthResult,
  CompleteMagicLinkBody,
  OAuthCallbackQuery,
  OAuthProviderParams,
  OAuthUrl,
  OAuthUrlQuery,
  RequestEmailLoginBody,
  VerifyOtpBody,
} from './schemas.js';
import { clearSessionCookie, revokeAuthSession } from './session.js';

export function registerAuthRoutes(api: ApiRouter) {
  api.route({
    method: 'post',
    path: '/auth/email/request',
    operationId: 'requestEmailLogin',
    summary: 'Send a login OTP + magic link',
    description: [
      'Checks deliverability first (Plunk verify): undeliverable, no-MX and disposable addresses are rejected with `EMAIL_UNDELIVERABLE` (with `details.suggestedEmail` for typos). The check runs for every address, so it reveals nothing about which emails have accounts.',
      'Otherwise always returns the same acknowledgement. A new challenge invalidates older unused ones for the address. No account is created until the OTP or magic link is verified (§6.1).',
    ].join('\n\n'),
    tags: ['Auth'],
    auth: 'public',
    body: RequestEmailLoginBody,
    response: { status: 202, description: 'Challenge sent', schema: ChallengeAck },
    errors: ['EMAIL_UNDELIVERABLE', 'RATE_LIMITED'],
  });

  api.route({
    method: 'post',
    path: '/auth/email/magic-link',
    operationId: 'completeMagicLink',
    summary: 'Complete a magic link (explicit confirmation)',
    description:
      'The web landing page must call this from a user action; a plain GET of the link never consumes it (§6.1). Consumes the whole challenge, so its OTP stops working.',
    tags: ['Auth'],
    auth: 'public',
    body: CompleteMagicLinkBody,
    response: {
      status: 200,
      description: 'Signed in (EMAIL_LOGIN) or email changed (EMAIL_CHANGE)',
      schema: AuthResult,
      headers: { 'Set-Cookie': 'Session cookie (HTTP-only)' },
    },
    errors: ['AUTH_CHALLENGE_INVALID', 'ACCOUNT_INACTIVE', 'RATE_LIMITED'],
  });

  api.route({
    method: 'post',
    path: '/auth/email/otp',
    operationId: 'verifyEmailOTP',
    summary: 'Complete a challenge with its OTP',
    description: 'Five failed attempts revoke the challenge.',
    tags: ['Auth'],
    auth: 'public',
    body: VerifyOtpBody,
    response: {
      status: 200,
      description: 'Signed in (EMAIL_LOGIN) or email changed (EMAIL_CHANGE)',
      schema: AuthResult,
      headers: { 'Set-Cookie': 'Session cookie (HTTP-only)' },
    },
    errors: ['AUTH_CHALLENGE_INVALID', 'ACCOUNT_INACTIVE', 'RATE_LIMITED'],
  });

  api.route({
    method: 'get',
    path: '/auth/oauth/:provider/url',
    operationId: 'getOAuthURL',
    summary: 'Start Google or Apple sign-in',
    description:
      '`intent=LINK` requires a signed-in user and links the provider to that account (§6.2).',
    tags: ['Auth'],
    auth: 'public',
    params: OAuthProviderParams,
    query: OAuthUrlQuery,
    response: { status: 200, description: 'Provider authorization URL', schema: OAuthUrl },
    errors: ['UNAUTHENTICATED'],
  });

  api.route({
    method: 'get',
    path: '/auth/oauth/:provider/callback',
    operationId: 'completeOAuth',
    summary: 'OAuth redirect target (Google)',
    description:
      'Validates state, PKCE and the provider response, then redirects to the saved return path. On an email match without a linked identity, redirects with `error=ACCOUNT_LINK_REQUIRED`.',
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
  });

  api.route({
    method: 'post',
    path: '/auth/oauth/:provider/callback',
    operationId: 'completeOAuthFormPost',
    summary: 'OAuth redirect target (Apple form_post)',
    tags: ['Auth'],
    auth: 'public',
    params: OAuthProviderParams,
    body: AppleCallbackBody,
    response: {
      status: 302,
      description: 'Redirect to the web app',
      headers: { Location: 'Web app URL' },
    },
    errors: ['AUTH_CHALLENGE_INVALID', 'ACCOUNT_LINK_REQUIRED', 'ACCOUNT_INACTIVE'],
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
