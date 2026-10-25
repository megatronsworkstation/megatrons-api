import { defineConfig } from './src/config/app-config.js';

/**
 * Business configuration. Validated at boot; an invalid file fails the deploy.
 * Secrets (API keys, DB URLs) belong in environment variables, not here.
 */
export default defineConfig({
  timezone: 'Africa/Lagos', // WAT, UTC+1

  schedule: {
    weekly: {
      mon: { open: '09:00', close: '20:00' },
      tue: { open: '09:00', close: '20:00' },
      wed: { open: '09:00', close: '20:00' },
      thu: { open: '09:00', close: '20:00' },
      fri: { open: '09:00', close: '20:00' },
      sat: { open: '09:00', close: '20:00' },
      sun: { open: '13:00', close: '20:00' },
    },
    // Holidays and one-off hours. Each check-in records the closing time it used,
    // so editing these later never rewrites history.
    overrides: [
      // { date: '2026-12-25', closed: true, note: 'Christmas' },
      // { date: '2026-12-24', open: '09:00', close: '16:00' },
    ],
  },

  dayCountingMode: 'ATTENDANCE_DAYS',
  lateHourlyPolicy: 'ALLOW_SHORTENED_WITH_ACK',

  // TODO: replace with the real receiving account(s).
  paymentDestinations: [
    {
      id: 'primary',
      bankName: 'Nomba Microfinance Bank',
      accountName: 'Megatrons Workstation Ltd',
      accountNumber: '8764975217',
      active: true,
    },
  ],
  paymentReferencePrefix: 'MGT',

  // TODO: real support contacts (shown in rejection/revocation emails).
  support: {
    email: 'megatronworkstation@gmail.com',
  },

  email: {
    // TODO: a sender on a domain verified in Plunk.
    from: { name: 'Megatron', email: 'no-reply@example.com' },
    signupCheck: { enabled: true, blockDisposable: true, failOpen: true, cacheHours: 24 },
  },

  auth: {
    challengeTtlMinutes: 10,
    otpLength: 6,
    maxOtpAttempts: 5,
    resendIntervalSeconds: 60,
    sessionTtlDays: 30,
    oauthStateTtlMinutes: 10,
    allowedReturnPaths: ['/', '/dashboard', '/plans', '/admin'],
    rateLimits: { perEmailPerHour: 5, perIpPerHour: 30 },
  },

  uploads: {
    maxBytes: 10 * 1024 * 1024,
    allowedTypes: ['image/jpeg', 'image/png', 'application/pdf'],
    uploadUrlTtlSeconds: 600,
    downloadUrlTtlSeconds: 300,
  },

  pagination: { defaultLimit: 20, maxLimit: 100 },
  requestKeyTtlDays: 7,
});
