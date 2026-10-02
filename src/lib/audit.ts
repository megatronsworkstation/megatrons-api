import type { Executor } from '../db/client.js';
import { adminActions } from '../db/schema/index.js';

export interface AdminActionInput {
  adminId: string;
  action: string;
  targetType: string;
  targetId: string;
  reason?: string | null;
  /** Before/after values. Never include tokens, OTPs, full voucher codes or file contents. */
  changes?: Record<string, unknown>;
  requestId?: string;
}

/** §5.12 — call inside the same transaction as the action it records. */
export async function recordAdminAction(db: Executor, input: AdminActionInput): Promise<void> {
  await db.insert(adminActions).values({
    adminId: input.adminId,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    reason: input.reason ?? null,
    changes: input.changes ?? null,
    requestId: input.requestId ?? null,
  });
}
