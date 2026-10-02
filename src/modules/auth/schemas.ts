import { z } from 'zod';
import { Email, Id } from '../../http/schemas.js';
import { Me } from '../me/schemas.js';

export const ReturnPath = z
  .string()
  .startsWith('/')
  .max(200)
  .meta({ description: 'Relative path on the web app; must be on the configured allowlist' });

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

export const OAuthUrlQuery = z.object({
  intent: z.enum(['LOGIN', 'LINK']).default('LOGIN'),
  returnPath: ReturnPath.optional(),
});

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
