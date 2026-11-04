import { z } from 'zod';

const base64Key32 = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /** Pooled connection (Supabase transaction pooler in production). */
  DATABASE_URL: z.string().url(),
  /** Direct connection, used by migrations only. */
  DATABASE_DIRECT_URL: z.string().url().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),

  /** Public base URL of this API, e.g. https://api.example.com */
  API_URL: z.string().url().default('http://localhost:4000'),
  /** Comma-separated browser origins allowed for CORS + CSRF origin checks. */
  WEB_ORIGINS: z
    .string()
    .default('http://localhost:3000,http://localhost:3001,http://localhost:3100,https://megatrons-app.vercel.app,https://megatrons-admin-app.vercel.app')
    .transform((v) => {
      const origins = v
        .split(',')
        .map((s) => s.trim().replace(/\/+$/, ''))
        .filter(Boolean);
      if (process.env.NODE_ENV !== 'production') {
        const localDevOrigins = ['http://localhost:3000', 'http://localhost:3001'];
        for (const loc of localDevOrigins) {
          if (!origins.some((o) => o.toLowerCase() === loc)) {
            origins.push(loc);
          }
        }
      }
      return origins;
    }),
  COOKIE_DOMAIN: z.string().optional(),

  /** Keyed hashing for session tokens, OTPs, magic links, voucher codes. */
  HASH_SECRET: z.string().min(32),
  /** AES-256-GCM key for encrypted voucher codes. Kept outside the database. */
  VOUCHER_ENCRYPTION_KEY: base64Key32,

  CRON_SECRET: z.string().min(16).optional(),

  /**
   * Where receipt files live. When set, that driver's settings are required at startup.
   * Unset means S3, configured lazily (uploads fail until S3_* is set).
   */
  RECEIPT_STORAGE: z.enum(['s3', 'supabase']).optional(),

  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  /** Supabase Storage receipt driver. The service role key is server-only; never send it to clients. */
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  /** A private bucket (no public access). */
  SUPABASE_RECEIPTS_BUCKET: z.string().optional(),
  /**
   * Signs the Realtime tokens apps use for private channels (GET /v1/realtime/token): the secret
   * Supabase verifies HS256 JWTs with (legacy JWT secret, or a shared secret imported in JWT Keys).
   */
  SUPABASE_JWT_SECRET: z.string().min(32).optional(),
  /** Key id for an imported signing key, sent as the JWT `kid` header. */
  SUPABASE_JWT_KID: z.string().optional(),
  /** File storage limit shown to staff. Defaults to 1 GiB (Supabase Free) with RECEIPT_STORAGE=supabase. */
  STORAGE_LIMIT_BYTES: z.coerce.number().int().positive().optional(),

  PLUNK_API_KEY: z.string().optional(),
  PLUNK_API_URL: z.string().url().default('https://next-api.useplunk.com'),

  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
  BOOTSTRAP_ADMIN_NAME: z.string().optional(),

  /** Nomba integration credentials */
  NOMBA_API_BASE: z.string().url().default('https://api.nomba.com'),
  NOMBA_CLIENT_ID: z.string().optional(),
  NOMBA_PRIVATE_KEY: z.string().optional(),
  NOMBA_ACCOUNT_ID: z.string().optional(),
  NOMBA_WEBHOOK_SECRET: z.string().optional(),
  /** Automatically trigger mock webhook 10s after checkout (useful for testing/demos) */
  NOMBA_MOCK_AUTO_VERIFY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
}).superRefine((e, ctx) => {
  const required = {
    s3: ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'],
    supabase: ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_RECEIPTS_BUCKET'],
  } as const;
  for (const key of e.RECEIPT_STORAGE ? required[e.RECEIPT_STORAGE] : []) {
    if (!e[key])
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `required when RECEIPT_STORAGE=${e.RECEIPT_STORAGE}`,
      });
  }
});

export type Env = z.infer<typeof EnvSchema>;

/** Parses environment variables; exported for tests. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  // Treat empty values (`KEY=` in .env files) as unset.
  const raw = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment variables:\n${issues}`);
  }
  return parsed.data;
}

export const env = parseEnv(process.env);
export const isProd = env.NODE_ENV === 'production';
