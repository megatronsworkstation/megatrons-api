import { z } from 'zod';

export const ReturnPath = z
  .string()
  .startsWith('/')
  .max(200)
  .meta({ description: 'Relative path on the web app; must be on the configured allowlist' });

export const OAuthProviderParams = z.object({ provider: z.enum(['google']) });

export const CsrfToken = z.object({ token: z.string() }).meta({ id: 'CsrfToken' });

export const OAuthUrlQuery = z.object({
  intent: z.enum(['LOGIN', 'LINK']).default('LOGIN'),
  returnPath: ReturnPath.optional(),
});

export const OAuthUrl = z.object({ url: z.url() });
export const ClaimInvitationBody = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), returnPath: ReturnPath.optional(),
}).strict();

export const OAuthCallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(200).optional(),
});
