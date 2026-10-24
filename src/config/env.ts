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
    .default('http://localhost:3000,http://localhost:3001,https://megatrons-app.vercel.app,https://megatrons-admin-app.vercel.app')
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

  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  PLUNK_API_KEY: z.string().optional(),
  PLUNK_API_URL: z.string().url().default('https://next-api.useplunk.com'),

  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  APPLE_CLIENT_ID: z.string().optional(),
  APPLE_TEAM_ID: z.string().optional(),
  APPLE_KEY_ID: z.string().optional(),
  APPLE_PRIVATE_KEY: z.string().optional(),

  BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
  BOOTSTRAP_ADMIN_NAME: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

function loadEnv(): Env {
  // Treat empty values (`KEY=` in .env files) as unset.
  const raw = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ''));
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment variables:\n${issues}`);
  }
  return parsed.data;
}

export const env = loadEnv();
export const isProd = env.NODE_ENV === 'production';
