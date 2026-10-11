/* global require, process, URL */
/* eslint-disable @typescript-eslint/no-require-imports -- NODE_PATH supplies the external CommonJS test dependency. */
const S3rver = require('s3rver');
const AWSAccount = require('s3rver/lib/models/account');
const fs = require('node:fs');
const endpoint = new URL(process.env.S3_ENDPOINT);
if (endpoint.hostname !== '127.0.0.1' || !process.env.E2E_STORAGE_DIRECTORY) {
  throw new Error('Use a loopback endpoint and a dedicated fixture directory.');
}
fs.mkdirSync(process.env.E2E_STORAGE_DIRECTORY, { recursive: true });
AWSAccount.DUMMY_ACCOUNT.createKeyPair(process.env.S3_ACCESS_KEY_ID, process.env.S3_SECRET_ACCESS_KEY);
// S3rver parses SigV4 but does not validate it; this tests transport and bytes only.
const storage = new S3rver({
  address: '127.0.0.1', port: Number(endpoint.port),
  directory: process.env.E2E_STORAGE_DIRECTORY, silent: true,
  allowMismatchedSignatures: false, vhostBuckets: false,
  configureBuckets: [{ name: process.env.S3_BUCKET }],
});
storage.run().then(() => process.stdout.write('STORAGE_READY\n')).catch(() => process.exit(1));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => storage.close().finally(() => process.exit(0)));
}
