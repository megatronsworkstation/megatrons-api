import { pgEnum } from 'drizzle-orm/pg-core';

export const userType = pgEnum('user_type', ['USER', 'ADMIN']);
export const userStatus = pgEnum('user_status', ['ACTIVE', 'SUSPENDED', 'DEACTIVATED']);
export const authProvider = pgEnum('auth_provider', ['GOOGLE', 'APPLE', 'EMAIL']);
export const challengePurpose = pgEnum('challenge_purpose', ['EMAIL_LOGIN', 'EMAIL_CHANGE']);
export const oauthIntent = pgEnum('oauth_intent', ['LOGIN', 'LINK']);

export const planStatus = pgEnum('plan_status', ['ACTIVE', 'ARCHIVED']);
export const planTier = pgEnum('plan_tier', ['BASIC', 'VIP', 'CONFERENCE', 'ADDON']);
export const durationUnit = pgEnum('duration_unit', ['HOURS', 'DAYS']);
export const dayCountingMode = pgEnum('day_counting_mode', ['CONSECUTIVE_DAYS', 'ATTENDANCE_DAYS']);
export const perkStatus = pgEnum('perk_status', ['ACTIVE', 'ARCHIVED']);

export const purchaseStatus = pgEnum('purchase_status', [
  'AWAITING_RECEIPT',
  'PENDING_VERIFICATION',
  'VERIFIED',
  'REJECTED',
  'CANCELLED',
]);
export const voucherStatus = pgEnum('voucher_status', ['UNUSED', 'REDEEMED', 'REVOKED']);
/** How a walk-in paid at the desk. */
export const deskPaymentMethod = pgEnum('desk_payment_method', ['CASH', 'TRANSFER', 'POS']);
export const usageSessionStatus = pgEnum('usage_session_status', [
  'ACTIVE',
  'EXPIRED',
  'TERMINATED',
]);

export const notificationType = pgEnum('notification_type', [
  'LOGIN_CHALLENGE',
  'EMAIL_CHANGE_CHALLENGE',
  'EMAIL_CHANGED_NOTICE',
  'ACCOUNT_INVITATION',
  'VOUCHER_ISSUED',
  'VOUCHER_RESENT',
  'PURCHASE_REJECTED',
  'VOUCHER_REVOKED',
  'SESSION_ACTIVATED',
]);
export const notificationStatus = pgEnum('notification_status', ['PENDING', 'SENT', 'FAILED']);
export const requestKeyStatus = pgEnum('request_key_status', ['IN_PROGRESS', 'COMPLETED']);

export const USER_TYPES = userType.enumValues;
export const USER_STATUSES = userStatus.enumValues;
export const AUTH_PROVIDERS = authProvider.enumValues;
export const PLAN_STATUSES = planStatus.enumValues;
export const PLAN_TIERS = planTier.enumValues;
export const DURATION_UNITS = durationUnit.enumValues;
export const DAY_COUNTING_MODES = dayCountingMode.enumValues;
export const PURCHASE_STATUSES = purchaseStatus.enumValues;
export const VOUCHER_STATUSES = voucherStatus.enumValues;
export const USAGE_SESSION_STATUSES = usageSessionStatus.enumValues;
export const DESK_PAYMENT_METHODS = deskPaymentMethod.enumValues;
