import { pino } from 'pino';
import { env } from '../config/env.js';

/**
 * Plain JSON to stdout (no transports: they use worker threads, which serverless
 * platforms handle poorly). Secrets are redacted defensively (§11.3).
 */
export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.cookie',
      'req.headers.authorization',
      'req.headers["x-csrf-token"]',
      'res.headers["set-cookie"]',
      '*.otp',
      '*.token',
      '*.code',
      '*.voucherCode',
      '*.password',
      '*.encryptedCode',
      '*.codeHash',
      '*.tokenHash',
      '*.encryptedToken',
      '*.leaseToken',
    ],
    censor: '[redacted]',
  },
});
