import { sql } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import { keyedHash } from '../../lib/crypto.js';

/** Serializes identity creation and provisioning across serverless instances. */
export async function lockAuthIdentity(tx: Tx, identity: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${keyedHash('auth-lock', identity)}, 0))`);
}
