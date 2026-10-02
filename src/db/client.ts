import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { env } from '../config/env.js';
import * as schema from './schema/index.js';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
/** Anything that can run queries: the root db or an open transaction. */
export type Executor = Db | Tx;

let pool: pg.Pool | undefined;
let db: Db | undefined;

/**
 * Lazily-created pool, reused across invocations on a warm Vercel instance.
 * Keep max small: Supabase's transaction pooler multiplexes behind it.
 */
export function getDb(): Db {
  if (!db) {
    pool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      max: env.DATABASE_POOL_MAX,
      idleTimeoutMillis: 10_000,
    });
    db = drizzle(pool, { schema, casing: 'snake_case' });
  }
  return db;
}

export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
  db = undefined;
}
