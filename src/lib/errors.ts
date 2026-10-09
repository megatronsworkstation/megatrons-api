/** §13 — error codes and their HTTP status. */
export const ERROR_STATUS = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  ACCOUNT_INACTIVE: 403,
  VALIDATION_ERROR: 422,
  PLAN_UNAVAILABLE: 409,
  DUPLICATE_PLAN_TITLE: 409,
  DUPLICATE_USER_EMAIL: 409,
  PERK_CONFLICT: 409,
  PERK_IN_USE: 409,
  RECEIPT_CHANGED: 409,
  PAYMENT_AMOUNT_MISMATCH: 409,
  PAYMENT_ALREADY_USED: 409,
  VOUCHER_REVOKED: 409,
  VOUCHER_REDEEMED: 409,
  USER_HAS_ACTIVE_SESSION: 409,
  SESSION_EXPIRED: 409,
  SESSION_TERMINATED: 409,
  OUTSIDE_OPENING_HOURS: 409,
  INSUFFICIENT_TIME_BEFORE_CLOSING: 409,
  INVALID_STATE: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  /** Same key is still being processed by another request. */
  REQUEST_IN_PROGRESS: 409,
  ACCOUNT_LINK_REQUIRED: 409,
  AUTH_CHALLENGE_INVALID: 400,
  AUTH_PROVIDER_UNAVAILABLE: 503,
  STORAGE_UNAVAILABLE: 503,
  /** Plunk deliverability check rejected the address (§6 of the build plan). */
  EMAIL_UNDELIVERABLE: 422,
  RATE_LIMITED: 429,
  PAYLOAD_TOO_LARGE: 413,
  NOT_IMPLEMENTED: 501,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;
export const ERROR_CODES = Object.keys(ERROR_STATUS) as ErrorCode[];

export type FieldErrors = Record<string, string[]>;

export class AppError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly fieldErrors?: FieldErrors,
    /** Extra machine-readable context safe to return (e.g. suggestedEmail). */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.status = ERROR_STATUS[code];
  }
}

export const notFound = (what = 'Record') => new AppError('NOT_FOUND', `${what} not found.`);
export const notImplemented = (operation: string) =>
  new AppError('NOT_IMPLEMENTED', `${operation} is not implemented yet.`);

const PG_UNIQUE_VIOLATION = '23505';

/** Returns the violated constraint name when `err` is a Postgres unique violation. */
export function uniqueViolation(err: unknown): string | undefined {
  const e = (err as { cause?: unknown })?.cause ?? err;
  if (e && typeof e === 'object' && (e as { code?: string }).code === PG_UNIQUE_VIOLATION) {
    return (e as { constraint?: string }).constraint ?? '';
  }
  return undefined;
}
