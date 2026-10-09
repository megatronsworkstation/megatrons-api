// Test env defaults; a real Postgres is required (see README).
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??=
  process.env.TEST_DATABASE_URL ?? 'postgres://megatron:megatron@localhost:5432/megatron_test';
process.env.HASH_SECRET ??= 'test-hash-secret-test-hash-secret-test-hash';
process.env.VOUCHER_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
process.env.CRON_SECRET ??= 'test-cron-secret-123';
process.env.WEB_ORIGINS ??= 'http://localhost:3000';
process.env.GOOGLE_CLIENT_ID ??= 'test-google-client';
process.env.GOOGLE_CLIENT_SECRET ??= 'test-google-secret';
process.env.S3_ENDPOINT ??= 'https://storage.test.invalid';
process.env.S3_BUCKET ??= 'test-receipts';
process.env.S3_ACCESS_KEY_ID ??= 'test-storage-access';
process.env.S3_SECRET_ACCESS_KEY ??= 'test-storage-secret';
