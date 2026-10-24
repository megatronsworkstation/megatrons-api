import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import type { ApiRouter } from '../../http/route.js';
import { Timestamp } from '../../http/schemas.js';
import { notImplemented } from '../../lib/errors.js';

export const REALTIME_TOKEN_TTL_SECONDS = 3600;

const RealtimeToken = z
  .object({
    token: z.string().meta({ description: 'HS256 JWT for supabase-js `accessToken`' }),
    expiresAt: Timestamp,
  })
  .meta({ id: 'RealtimeToken' });

const b64url = (value: object | string) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

/** HS256 JWT Supabase accepts: role/aud authenticated, plus app_role for the staff topic policy. */
export function realtimeToken(user: { id: string; type: 'ADMIN' | 'USER' }, now = new Date()) {
  if (!env.SUPABASE_JWT_SECRET) throw notImplemented('Realtime tokens (SUPABASE_JWT_SECRET)');
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + REALTIME_TOKEN_TTL_SECONDS;
  const header = {
    alg: 'HS256',
    typ: 'JWT',
    ...(env.SUPABASE_JWT_KID ? { kid: env.SUPABASE_JWT_KID } : {}),
  };
  const claims = {
    sub: user.id,
    role: 'authenticated',
    aud: 'authenticated',
    app_role: user.type,
    iat,
    exp,
  };
  const unsigned = `${b64url(header)}.${b64url(claims)}`;
  const signature = createHmac('sha256', env.SUPABASE_JWT_SECRET)
    .update(unsigned)
    .digest('base64url');
  return { token: `${unsigned}.${signature}`, expiresAt: new Date(exp * 1000).toISOString() };
}

export function registerRealtimeRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/realtime/token',
    operationId: 'getRealtimeToken',
    summary: 'Token for private Supabase Realtime channels',
    description: [
      'Pass it to supabase-js as `accessToken` and join with `{ config: { private: true } }`.',
      'Customers can read only `customer:<their id>`; staff can also read `admin:events`. Valid for an hour; fetch a new one before it expires.',
      'Answers 501 when SUPABASE_JWT_SECRET is not configured; apps then poll instead.',
    ].join('\n\n'),
    tags: ['Realtime'],
    auth: 'user',
    response: { status: 200, description: 'Realtime token', schema: RealtimeToken },
    errors: ['NOT_IMPLEMENTED'],
    handler: async ({ auth, res }) => {
      res.setHeader('Cache-Control', 'no-store');
      return realtimeToken(auth!.user);
    },
  });
}
