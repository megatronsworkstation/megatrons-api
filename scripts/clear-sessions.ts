import { getDb } from '../src/db/client.js';
import {
  usageSessions,
  checkIns,
  purchaseReceipts,
  deskSales,
  purchaseSessions,
  nombaIncomingPayments,
  nombaEvents,
  users,
} from '../src/db/schema/index.js';

async function main() {
  const db = getDb();

  console.log('Clearing existing check-ins, active sessions, and purchases for a fresh testing state...');

  // 1. Delete all check-ins (attendance logs)
  const delCheckIns = await db.delete(checkIns).returning({ id: checkIns.id });
  console.log(`✓ Deleted ${delCheckIns.length} check_ins rows`);

  // 2. Delete all usage sessions (active passes / seats)
  const delUsage = await db.delete(usageSessions).returning({ id: usageSessions.id });
  console.log(`✓ Deleted ${delUsage.length} usage_sessions rows`);

  // 3. Nullify latest_receipt_id and reviewed_receipt_id on purchase_sessions to break circular FK constraint
  await db.update(purchaseSessions).set({ latestReceiptId: null, reviewedReceiptId: null });
  console.log(`✓ Detached receipts from purchase_sessions`);

  // 4. Delete desk sales and purchase receipts
  const delDesk = await db.delete(deskSales).returning({ id: deskSales.id });
  console.log(`✓ Deleted ${delDesk.length} desk_sales rows`);

  const delReceipts = await db.delete(purchaseReceipts).returning({ id: purchaseReceipts.id });
  console.log(`✓ Deleted ${delReceipts.length} purchase_receipts rows`);

  // 5. Delete purchase sessions
  const delPurchases = await db.delete(purchaseSessions).returning({ id: purchaseSessions.id });
  console.log(`✓ Deleted ${delPurchases.length} purchase_sessions rows`);

  // 6. Reset user purchase activity timestamps
  await db.update(users).set({
    lastPurchaseAt: null,
    lastVerifiedPurchaseAt: null,
  });
  console.log(`✓ Reset user purchase activity timestamps`);

  // 7. Clear Nomba incoming payments & events
  const delNombaPayments = await db.delete(nombaIncomingPayments).returning({ id: nombaIncomingPayments.transactionId });
  console.log(`✓ Deleted ${delNombaPayments.length} nomba_incoming_payments rows`);

  const delNombaEvents = await db.delete(nombaEvents).returning({ id: nombaEvents.id });
  console.log(`✓ Deleted ${delNombaEvents.length} nomba_events rows`);

  console.log('\nAll active passes and sessions cleared! You now have a clean slate.');
  process.exit(0);
}

main().catch((err) => {
  console.error('Error clearing sessions:', err);
  process.exit(1);
});
