import { z } from 'zod';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM (24h)');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

const OpenDay = z
  .object({ open: hhmm, close: hhmm })
  .refine((d) => d.open < d.close, 'open must be before close');
const Day = z.union([OpenDay, z.literal('closed')]);

const Override = z.union([
  z.object({ date: isoDate, closed: z.literal(true), note: z.string().optional() }),
  z
    .object({ date: isoDate, open: hhmm, close: hhmm, note: z.string().optional() })
    .refine((d) => d.open < d.close, 'open must be before close'),
]);

const PaymentDestination = z.object({
  /** Stable identifier stored on verified purchases. Never reuse for a different account. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/),
  bankName: z.string().min(1),
  accountName: z.string().min(1),
  accountNumber: z.string().min(1),
  /** Only active destinations are offered on new purchases. */
  active: z.boolean().default(true),
});

export const AppConfigSchema = z
  .object({
    timezone: z.literal('Africa/Lagos'),
    schedule: z.object({
      weekly: z.object({
        mon: Day,
        tue: Day,
        wed: Day,
        thu: Day,
        fri: Day,
        sat: Day,
        sun: Day,
      }),
      overrides: z.array(Override).default([]),
    }),
    dayCountingMode: z.literal('ATTENDANCE_DAYS'),
    lateHourlyPolicy: z.enum(['BLOCK_LATE_ACTIVATION', 'ALLOW_SHORTENED_WITH_ACK']),
    paymentDestinations: z.array(PaymentDestination).min(1),
    /** Prefix for the customer-facing payment reference, e.g. MGT-7K3Q9P */
    paymentReferencePrefix: z
      .string()
      .regex(/^[A-Z]{2,6}$/)
      .default('MGT'),
    support: z.object({
      email: z.string().email().optional(),
      phone: z.string().optional(),
      whatsapp: z.string().optional(),
    }),
    email: z.object({
      from: z.object({ name: z.string(), email: z.string().email() }),
      replyTo: z.string().email().optional(),
      signupCheck: z.object({
        enabled: z.boolean().default(true),
        blockDisposable: z.boolean().default(true),
        /** Allow login requests through when the verification provider is unavailable. */
        failOpen: z.boolean().default(true),
        cacheHours: z.number().int().positive().default(24),
      }),
    }),
    auth: z.object({
      challengeTtlMinutes: z.number().int().positive().default(10),
      otpLength: z.number().int().min(6).max(8).default(6),
      maxOtpAttempts: z.number().int().positive().default(5),
      resendIntervalSeconds: z.number().int().positive().default(60),
      sessionTtlDays: z.number().int().positive().default(30),
      oauthStateTtlMinutes: z.number().int().positive().default(10),
      invitationTtlDays: z.number().int().min(1).max(30).default(7),
      /** Relative paths the web app may be redirected to after login. */
      allowedReturnPaths: z.array(z.string().startsWith('/')).default(['/']),
      rateLimits: z.object({
        perEmailPerHour: z.number().int().positive().default(5),
        perIpPerHour: z.number().int().positive().default(30),
      }),
    }),
    uploads: z.object({
      maxBytes: z
        .number()
        .int()
        .positive()
        .default(10 * 1024 * 1024),
      allowedTypes: z
        .array(z.enum(['image/jpeg', 'image/png', 'application/pdf']))
        .default(['image/jpeg', 'image/png', 'application/pdf']),
      uploadUrlTtlSeconds: z.number().int().positive().default(600),
      downloadUrlTtlSeconds: z.number().int().positive().default(300),
    }),
    pagination: z.object({
      defaultLimit: z.number().int().positive().default(20),
      maxLimit: z.number().int().positive().default(100),
    }),
    requestKeyTtlDays: z.number().int().positive().default(7),
    jobs: z.object({
      batchSize: z.int().min(1).max(100).default(20),
      leaseSeconds: z.int().min(30).max(600).default(120),
      maxAttempts: z.int().min(1).max(20).default(8),
      retryBaseSeconds: z.int().min(1).max(3600).default(60),
      /** Below Plunk's hosted 24-hour key lifetime. Never extend blindly. */
      retryWindowHours: z.number().positive().max(23).default(23),
      receiptObjectTtlHours: z.int().min(1).max(168).default(24),
      adminEventRetentionDays: z.int().min(1).max(90).default(7),
      authRetentionDays: z.int().min(1).max(90).default(30),
    }).default(() => ({ batchSize: 20, leaseSeconds: 120, maxAttempts: 8,
      retryBaseSeconds: 60, retryWindowHours: 23, receiptObjectTtlHours: 24,
      adminEventRetentionDays: 7, authRetentionDays: 30 })),
  })
  .superRefine((cfg, ctx) => {
    const ids = cfg.paymentDestinations.map((d) => d.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: 'custom', path: ['paymentDestinations'], message: 'duplicate id' });
    }
    if (!cfg.paymentDestinations.some((d) => d.active)) {
      ctx.addIssue({
        code: 'custom',
        path: ['paymentDestinations'],
        message: 'at least one destination must be active',
      });
    }
    const dates = cfg.schedule.overrides.map((o) => o.date);
    if (new Set(dates).size !== dates.length) {
      ctx.addIssue({ code: 'custom', path: ['schedule', 'overrides'], message: 'duplicate date' });
    }
  });

export type AppConfigInput = z.input<typeof AppConfigSchema>;
export type AppConfig = z.output<typeof AppConfigSchema>;
export type Weekday = keyof AppConfig['schedule']['weekly'];

/** Typed helper for megatron.config.ts. Validation happens in parseAppConfig at boot. */
export function defineConfig(config: AppConfigInput): AppConfigInput {
  return config;
}

export function parseAppConfig(input: unknown): AppConfig {
  const parsed = AppConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid megatron.config.ts:\n${issues}`);
  }
  return parsed.data;
}
