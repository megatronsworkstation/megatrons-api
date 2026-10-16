import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { configureTestEnv } from './env.js';

/** Recreates only the explicitly selected disposable database once per run. */
export default async function setup() {
  const pool = new pg.Pool({
    connectionString: configureTestEnv(),
    connectionTimeoutMillis: 5_000,
  });
  try {
    await pool.query(
      'drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;',
    );
    await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  } finally {
    await pool.end();
  }
}
