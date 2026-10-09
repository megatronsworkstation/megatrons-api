import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyGoogleIdToken } from '../src/modules/auth/oidc.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keys = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key', kty: 'RSA', alg: 'RS256', use: 'sig' }] };
const claims = {
  iss: 'https://accounts.google.com', aud: 'test-client', sub: 'test-subject',
  iat: 1000, exp: 2000, nonce: 'test-nonce', email: 'person@example.com', email_verified: true,
};
const context = { clientId: 'test-client', nonce: 'test-nonce', keys, now: 1500 };

function token(overrides: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const encoded = [
    { alg: 'RS256', kid: 'test-key', ...header }, { ...claims, ...overrides },
  ].map((value) => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
  return `${encoded}.${sign('RSA-SHA256', Buffer.from(encoded), privateKey).toString('base64url')}`;
}

describe('Google ID-token verification', () => {
  it('accepts a signed identity for the expected client and nonce', () => {
    expect(verifyGoogleIdToken(token(), context)).toEqual({ subject: 'test-subject', email: 'person@example.com' });
  });

  it.each<[string, Record<string, unknown>]>([
    ['issuer', { iss: 'https://attacker.example' }],
    ['audience', { aud: 'another-client' }],
    ['authorized party', { azp: 'another-client' }],
    ['multiple audiences without authorized party', { aud: ['test-client', 'another-client'] }],
    ['nonce', { nonce: 'another-nonce' }],
    ['expiry boundary', { exp: 1500 }],
    ['future issued-at', { iat: 1600 }],
    ['future not-before', { nbf: 1600 }],
    ['unverified email', { email_verified: false }],
    ['missing email', { email: undefined }],
  ])('rejects invalid %s', (_name, overrides) => {
    expect(() => verifyGoogleIdToken(token(overrides), context)).toThrow('Google identity could not be verified.');
  });

  it('rejects an algorithm change, an unknown key and unsupported critical headers', () => {
    for (const header of [{ alg: 'HS256' }, { kid: 'unknown' }, { crit: ['unknown'] }]) {
      expect(() => verifyGoogleIdToken(token({}, header), context)).toThrow();
    }
  });

  it('rejects payload tampering even when the claims look valid', () => {
    const parts = token().split('.');
    parts[1] = Buffer.from(JSON.stringify({ ...claims, sub: 'attacker' })).toString('base64url');
    expect(() => verifyGoogleIdToken(parts.join('.'), context)).toThrow();
  });

  it('rejects unsigned and oversized tokens', () => {
    expect(() => verifyGoogleIdToken('e30.e30.', context)).toThrow();
    expect(() => verifyGoogleIdToken('x'.repeat(20_000), context)).toThrow();
  });
});
