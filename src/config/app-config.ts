import { z } from 'zod';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM (24h)');
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .refine((v) => {
    const [y, m, d] = v.split('-').map(Number) as [number, number, number];
    const at = new Date(Date.UTC(y, m - 1, d));
    return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d;
  }, 'not a calendar date');

const OpenDay = z
  .object({ open: hhmm, close: hhmm })
  .refine((d) => d.open < d.close, 'open must be before close');
const Day = z.union([OpenDay, z.literal('closed')]);

export const WeeklySchedule = z.object({
  mon: Day,
  tue: Day,
  wed: Day,
  thu: Day,
  fri: Day,
  sat: Day,
  sun: Day,
});

/**
 * A holiday (`closed: true`) or one-off hours. `closed: false` means open, so it needs hours.
 * Output is normalized: `closed` appears only on closed days.
 */
export const ScheduleOverride = z
  .object({
    date: isoDate,
    closed: z.boolean().optional(),
    open: hhmm.optional(),
    close: hhmm.optional(),
    note: z.string().trim().max(200).optional(),
  })
  .superRefine((o, ctx) => {
    if (o.closed === true) return;
    if (!o.open || !o.close) {
      ctx.addIssue({
        code: 'custom',
        path: [o.open ? 'close' : 'open'],
        message: 'open and close are required unless closed is true',
      });
    } else if (o.open >= o.close) {
      ctx.addIssue({ code: 'custom', path: ['close'], message: 'open must be before close' });
    }
  })
  .transform((o) => {
    const note = o.note ? { note: o.note } : {};
    return o.closed === true
      ? { date: o.date, closed: true as const, ...note }
      : { date: o.date, open: o.open!, close: o.close!, ...note };
  });

export const ScheduleOverrides = z
  .array(ScheduleOverride)
  .max(366)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((o, i) => {
      if (seen.has(o.date))
        ctx.addIssue({ code: 'custom', path: [i, 'date'], message: 'duplicate date' });
      seen.add(o.date);
    });
  });

export const PaymentDestination = z.object({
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
      weekly: WeeklySchedule,
      overrides: ScheduleOverrides.default([]),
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
