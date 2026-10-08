import { getDb } from './client.js';
import { plans, planTypes } from './schema/catalog.js';

async function main() {
  const db = getDb();
  await db.delete(plans).execute();
  await db.delete(planTypes).execute();
  console.log('Database catalog wiped successfully.');
  process.exit(0);
}

main().catch(console.error);
