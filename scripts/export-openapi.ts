/**
 * Writes openapi.json (committed, for frontend codegen).
 * `--check` fails if the committed file is out of date (CI).
 */
import { readFileSync, writeFileSync } from 'node:fs';

process.env.DATABASE_URL ??= 'postgres://unused:unused@localhost:5432/unused';
process.env.HASH_SECRET ??= 'x'.repeat(48);
process.env.VOUCHER_ENCRYPTION_KEY ??= Buffer.alloc(32).toString('base64');

const { buildApi } = await import('../src/http/api.js');
const out = `${JSON.stringify(buildApi().document, null, 2)}\n`;
const file = new URL('../openapi.json', import.meta.url);

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(file, 'utf8');
  } catch {
    // missing file counts as stale
  }
  if (current !== out) {
    console.error('openapi.json is out of date. Run `npm run openapi:export`.');
    process.exit(1);
  }
  console.log('openapi.json is up to date.');
} else {
  writeFileSync(file, out);
  const doc = JSON.parse(out) as { paths: Record<string, object> };
  const ops = Object.values(doc.paths).reduce((n, p) => n + Object.keys(p).length, 0);
  console.log(`Wrote openapi.json (${ops} operations).`);
}
