/**
 * Fails when any registered operationId has no handler (those routes answer 501).
 * Also fails on duplicate operationIds.
 */
process.env.DATABASE_URL ??= 'postgres://unused:unused@localhost:5432/unused';
process.env.HASH_SECRET ??= 'x'.repeat(48);
process.env.VOUCHER_ENCRYPTION_KEY ??= Buffer.alloc(32).toString('base64');

const { buildApi } = await import('../src/http/api.js');
const { operations } = buildApi();

const missing = operations.filter((op) => !op.hasHandler);
const seen = new Map<string, number>();
for (const op of operations) seen.set(op.operationId, (seen.get(op.operationId) ?? 0) + 1);
const duplicates = [...seen].filter(([, n]) => n > 1).map(([id]) => id);

for (const op of missing) {
  console.error(`missing handler: ${op.operationId} (${op.method.toUpperCase()} ${op.path})`);
}
for (const id of duplicates) console.error(`duplicate operationId: ${id}`);

if (missing.length || duplicates.length) process.exit(1);
console.log(`All ${operations.length} operations have a handler.`);
