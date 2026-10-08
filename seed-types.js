import './src/config/env.js';
import { getDb, closeDb } from './src/db/client.js';
import { planTypes } from './src/db/schema/index.js';

async function run() {
  const db = getDb();
  await db.insert(planTypes).values([
    { name: 'BASIC', perks: 'Solar Power, Starlink Internet, Standard Workspace, Water' },
    { name: 'VIP', perks: 'Solar Power, Starlink Internet, Standard Workspace, Water, Private Space, VIP Refreshments, Private Table, Laptop Stand' },
    { name: 'CONFERENCE', perks: 'Adequate Seating, Projectors, Water Dispenser' },
    { name: 'ADDON', perks: '' }
  ]).onConflictDoNothing();
  console.log('Done');
  await closeDb();
}
run();
