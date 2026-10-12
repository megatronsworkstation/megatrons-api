import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

/** Recreates the test schema from migrations once per run. */
export default async function setup() {
  try { (process as any).loadEnvFile?.(); } catch {}
  const url =
    process.env.TEST_DATABASE_URL ?? 'postgres://megatron:megatron@localhost:5432/megatron_test';
  const pool = new pg.Pool({ connectionString: url });
  await pool.query(
    'drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;',
  );
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await pool.end();
}
