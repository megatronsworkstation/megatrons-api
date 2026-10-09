import { createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { safeEqual } from '../../lib/crypto.js';

const Header = z.object({ alg: z.literal('RS256'), kid: z.string().min(1).max(200), crit: z.array(z.string()).max(0).optional() });
const Claims = z.object({
  iss: z.string(), aud: z.union([z.string(), z.array(z.string()).min(1).max(10)]),
  azp: z.string().optional(), sub: z.string().min(1).max(255),
  exp: z.number().int(), iat: z.number().int(), nbf: z.number().int().optional(),
  nonce: z.string().min(1), email: z.email().max(254).optional(),
  email_verified: z.union([z.boolean(), z.enum(['true', 'false'])]).optional(),
});
export const SigningKeys = z.object({ keys: z.array(z.object({
  kid: z.string(), kty: z.string(), n: z.string().optional(), e: z.string().optional(),
  alg: z.string().optional(), use: z.string().optional(),
})).min(1).max(100) });

/** Uses only keys from the provider's configured JWKS URL, never a URL from a JWT header. */
export function verifyGoogleIdToken(token: string, input: {
  clientId: string; nonce: string; keys: z.output<typeof SigningKeys>; now?: number;
}) {
  try {
    if (token.length > 16_384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid JWT');
    const [headerPart, claimsPart, signaturePart] = token.split('.') as [string, string, string];
    const header = Header.parse(JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')));
    const claims = Claims.parse(JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8')));
    const jwk = input.keys.keys.find((key) => key.kid === header.kid && key.kty === 'RSA' &&
      (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'));
    if (!jwk?.n || !jwk.e) throw new Error('Unknown signing key');
    const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    if (!verify('RSA-SHA256', Buffer.from(`${headerPart}.${claimsPart}`), key, Buffer.from(signaturePart, 'base64url'))) throw new Error('Invalid signature');
    const now = input.now ?? Math.floor(Date.now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) ||
      !audiences.includes(input.clientId) || (claims.azp && claims.azp !== input.clientId) ||
      (audiences.length > 1 && claims.azp !== input.clientId) || claims.exp <= now ||
      claims.iat > now + 60 || claims.exp <= claims.iat || (claims.nbf !== undefined && claims.nbf > now) ||
      !safeEqual(claims.nonce, input.nonce) || !claims.email ||
      (claims.email_verified !== true && claims.email_verified !== 'true')) throw new Error('Invalid claims');
    return { subject: claims.sub, email: claims.email };
  } catch {
    throw new AppError('AUTH_CHALLENGE_INVALID', 'Google identity could not be verified.');
  }
}
