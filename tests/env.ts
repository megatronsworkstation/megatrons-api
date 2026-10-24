/** Migration setup and HTTP tests must use the same disposable database. */
export function configureTestEnv() {
  const url =
    process.env.TEST_DATABASE_URL ?? 'postgres://megatron:megatron@localhost:5432/megatron_test';
  const database = decodeURIComponent(new URL(url).pathname.slice(1));
  if (!/(?:^|[_-])test(?:$|[_-])/.test(database)) {
    throw new Error('TEST_DATABASE_URL must name a disposable database containing a test segment.');
  }
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = url;
  process.env.HASH_SECRET = 'test-hash-secret-test-hash-secret-test-hash';
  process.env.VOUCHER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.CRON_SECRET = 'test-cron-secret-123';
  process.env.WEB_ORIGINS = 'http://localhost:3000/';
  process.env.API_URL = 'http://localhost:4000';
  process.env.COOKIE_DOMAIN = '';
  process.env.LOG_LEVEL = 'silent';
  for (const name of [
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'PLUNK_API_KEY',
    'S3_BUCKET',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'S3_ENDPOINT',
  ]) {
    delete process.env[name];
  }
  return url;
}
