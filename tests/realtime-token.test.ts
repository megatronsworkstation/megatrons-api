import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/create-app.js';
import { env } from '../src/config/env.js';
import { closeDb, getDb } from '../src/db/client.js';
import { createUser, loginHeaders } from './helpers.js';

const app = createApp();
const db = getDb();
const secret = 'test-supabase-jwt-secret-0123456789abcdef';
afterEach(() => {
  env.SUPABASE_JWT_SECRET = undefined;
  env.SUPABASE_JWT_KID = undefined;
});
afterAll(closeDb);

const part = (jwt: string, i: number) =>
  JSON.parse(Buffer.from(jwt.split('.')[i]!, 'base64url').toString());
const token = async (type: 'USER' | 'ADMIN' = 'USER') => {
  const user = await createUser({ type });
  const res = await request(app)
    .get('/v1/realtime/token')
    .set(await loginHeaders(user.id));
  return { user, res };
};

describe('GET /v1/realtime/token', () => {
  it('signs an HS256 JWT Supabase accepts, valid for an hour', async () => {
    env.SUPABASE_JWT_SECRET = secret;
    const before = Math.floor(Date.now() / 1000);
    const { user, res } = await token();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const jwt: string = res.body.token;
    expect(part(jwt, 0)).toEqual({ alg: 'HS256', typ: 'JWT' });
    const claims = part(jwt, 1);
    expect(claims).toEqual({
      sub: user.id,
      role: 'authenticated',
      aud: 'authenticated',
      app_role: 'USER',
      iat: expect.any(Number),
      exp: expect.any(Number),
    });
    expect(claims.iat).toBeGreaterThanOrEqual(before);
    expect(claims.exp - claims.iat).toBe(3600);
    expect(res.body.expiresAt).toBe(new Date(claims.exp * 1000).toISOString());
    const [header, payload, signature] = jwt.split('.');
    expect(signature).toBe(
      createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url'),
    );
  });

  it('marks staff with app_role ADMIN and adds kid when configured', async () => {
    env.SUPABASE_JWT_SECRET = secret;
    env.SUPABASE_JWT_KID = 'megatron-realtime-1';
    const { res } = await token('ADMIN');
    expect(part(res.body.token, 0)).toEqual({
      alg: 'HS256',
      typ: 'JWT',
      kid: 'megatron-realtime-1',
    });
    expect(part(res.body.token, 1).app_role).toBe('ADMIN');
  });

  it('answers 501 without SUPABASE_JWT_SECRET, so apps poll', async () => {
    const { res } = await token();
    expect(res.status).toBe(501);
    expect(res.body.code).toBe('NOT_IMPLEMENTED');
  });

  it('needs a signed-in user', async () => {
    env.SUPABASE_JWT_SECRET = secret;
    await request(app).get('/v1/realtime/token').expect(401);
  });
});

describe('migration 0014 realtime policies', () => {
  const migration = readFileSync(
    new URL('../drizzle/0014_realtime-private.sql', import.meta.url),
    'utf8',
  );
  const policies = () =>
    db.execute<{ policyname: string; cmd: string; qual: string }>(
      sql`select policyname, cmd, qual from pg_policies where schemaname = 'realtime' and tablename = 'messages' order by policyname`,
    );

  it('does nothing on plain Postgres', async () => {
    await db.execute(sql.raw(migration));
    expect((await policies()).rows).toEqual([]);
  });

  it('creates read-only staff and customer policies, and can run again', async () => {
    const rollback = new Error('rollback');
    await expect(
      db.transaction(async (tx) => {
        // Stand-ins for Supabase's realtime and auth schemas. CI cannot create the
        // `authenticated` role, so the policies are compiled for PUBLIC here.
        await tx.execute(sql`create schema if not exists realtime`);
        await tx.execute(sql`create schema if not exists auth`);
        await tx.execute(
          sql`create table if not exists realtime.messages (topic text, extension text, payload jsonb)`,
        );
        await tx.execute(
          sql`create or replace function realtime.topic() returns text language sql as $$ select 'admin:events' $$`,
        );
        await tx.execute(
          sql`create or replace function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$`,
        );
        const forPublic = migration.replaceAll('TO authenticated', 'TO public');
        await tx.execute(sql.raw(forPublic));
        await tx.execute(sql.raw(forPublic));
        const rows = (
          await tx.execute<{ policyname: string; cmd: string; qual: string }>(
            sql`select policyname, cmd, qual from pg_policies where schemaname = 'realtime' and tablename = 'messages' order by policyname`,
          )
        ).rows;
        expect(rows.map((r) => [r.policyname, r.cmd])).toEqual([
          ['megatron customers read their own topic', 'SELECT'],
          ['megatron staff read admin events', 'SELECT'],
        ]);
        expect(rows[0]!.qual).toContain("'customer:'::text");
        expect(rows[1]!.qual).toContain("'ADMIN'::text");
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
