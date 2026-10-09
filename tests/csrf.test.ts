import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/lib/errors.js';
import { assertCsrf, originCheck } from '../src/middleware/csrf.js';
import { CSRF_COOKIE, csrfToken } from '../src/modules/auth/csrf.js';
import { SESSION_COOKIE } from '../src/modules/auth/session.js';

vi.mock('../src/config/env.js', () => ({
  env: { NODE_ENV: 'development', WEB_ORIGINS: ['http://localhost:3000'], HASH_SECRET: 'test-csrf-secret-test-csrf-secret-test-csrf-secret' },
  isProd: false,
}));

function checkOrigin(method: string, headers: Record<string, string> = {}) {
  const next = vi.fn();
  const req = { method, get: (name: string) => headers[name] } as unknown as Request;
  originCheck(req, {} as Response, next as NextFunction);
  return next;
}

describe('origin protection in development', () => {
  it('rejects an untrusted origin even when it carries no cookies', () => {
    expect(() => checkOrigin('POST', { origin: 'https://evil.example' })).toThrow(AppError);
  });

  it('rejects cookie-authenticated writes without an origin', () => {
    expect(() => checkOrigin('POST', { cookie: 'mg_session=opaque-session' })).toThrow(
      'Missing Origin header.',
    );
  });

  it('accepts writes from a configured web origin', () => {
    expect(
      checkOrigin('POST', {
        origin: 'http://localhost:3000',
        cookie: 'mg_session=opaque-session',
      }),
    ).toHaveBeenCalledOnce();
  });

  it('allows non-browser writes without cookies and safe methods', () => {
    expect(checkOrigin('POST')).toHaveBeenCalledOnce();
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(checkOrigin(method, { cookie: 'mg_session=opaque-session' })).toHaveBeenCalledOnce();
    }
  });
});

describe('session-bound CSRF tokens', () => {
  function req(session: string, cookie: string, header?: string) {
    return { cookies: { [SESSION_COOKIE]: session, [CSRF_COOKIE]: cookie }, get: () => header } as unknown as Request;
  }

  it('accepts the matching signed cookie and header', () => {
    const token = csrfToken('session-a');
    expect(() => assertCsrf(req('session-a', token, token))).not.toThrow();
  });

  it('rejects missing headers, forged pairs and tokens copied from another session', () => {
    const token = csrfToken('session-a');
    expect(() => assertCsrf(req('session-a', token))).toThrow('Missing or invalid CSRF token.');
    expect(() => assertCsrf(req('session-a', 'forged', 'forged'))).toThrow();
    expect(() => assertCsrf(req('session-b', token, token))).toThrow();
  });
});
