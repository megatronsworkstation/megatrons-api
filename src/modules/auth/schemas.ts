import { z } from 'zod';
import { Email, Id, Timestamp } from '../../http/schemas.js';
import { Me } from '../me/schemas.js';

export const ReturnPath = z
  .string()
  .max(1000)
  .meta({ description: 'Relative path or absolute URL on an allowed web origin' });

export const RequestEmailLoginBody = z.object({ email: Email, returnPath: ReturnPath.optional() });

export const CompleteMagicLinkBody = z.object({
  token: z.string().min(20).max(200).meta({ description: 'Token from the magic link URL' }),
});

export const VerifyOtpBody = z.object({
  challengeId: Id,
  otp: z.string().regex(/^\d{6,8}$/),
});

export const AuthResult = z
  .object({
    purpose: z.enum(['EMAIL_LOGIN', 'EMAIL_CHANGE']),
    user: Me,
    isNewUser: z.boolean(),
    returnPath: z.string(),
  })
  .meta({ id: 'AuthResult', description: 'Sets the session cookie on EMAIL_LOGIN' });

export const OAuthProviderParams = z.object({ provider: z.enum(['google', 'apple']) });

/** base64url without padding: 43 characters for a SHA-256 digest. */
export const HandoverChallenge = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'Expected base64url(SHA-256(verifier)), 43 characters')
  .meta({
    description:
      'base64url(SHA-256(verifier)). The app makes the verifier (32 random bytes, base64url), keeps it in an httpOnly cookie on its own origin, and later exchanges the handover code with it.',
  });

export const OAuthUrlQuery = z.object({
  intent: z.enum(['LOGIN', 'LINK']).default('LOGIN'),
  returnPath: ReturnPath.optional(),
  handoverChallenge: HandoverChallenge,
});

export const HandoverBody = z.object({
  code: z.string().max(200).meta({ description: 'The `code` from /auth/callback' }),
  verifier: z.string().max(200).meta({ description: 'The verifier behind handoverChallenge' }),
});

export const HandoverResult = z
  .object({
    token: z.string().meta({ description: 'Session token; set it as the app’s session cookie' }),
    expiresAt: Timestamp,
  })
  .meta({ id: 'HandoverResult' });

export const OAuthUrl = z.object({ url: z.url() });

export const OAuthCallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(200).optional(),
});

/** Apple uses response_mode=form_post. */
export const AppleCallbackBody = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(512).optional(),
  user: z
    .string()
    .max(4096)
    .optional()
    .meta({ description: 'JSON with name, sent on first consent only' }),
  error: z.string().max(200).optional(),
});
