import { getDb } from './client.js';
import { usageSessions, checkIns } from './schema/sessions.js';
import { vouchers } from './schema/purchases.js';
import { eq, and, sql } from 'drizzle-orm';
import { ActiveSessionResponse } from '../modules/sessions/schemas.js';

async function main() {
  const db = getDb();
  
  // Just get any session to test mapping
  const [session] = await db.select().from(usageSessions).limit(1);
  
  const serverNow = new Date();
  
  let todayCheckIn = null;
  let voucherCountRow = { count: 0 };
  
  if (session) {
    const businessDate = serverNow.toISOString().split('T')[0] as string;
    const [checkIn] = await db
      .select()
      .from(checkIns)
      .where(and(eq(checkIns.usageSessionId, session.id), eq(checkIns.businessDate, businessDate)));
    todayCheckIn = checkIn || null;
    
    const [vc] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(vouchers)
        .where(and(eq(vouchers.userId, session.userId), eq(vouchers.status, 'UNUSED')));
    if (vc) voucherCountRow = vc as any;
  }

  let mappedSession = null;
  if (session) {
    const plan = session.planSnapshot as any;
    const now = serverNow.getTime();
    const expiresAtMs = session.expiresAt ? session.expiresAt.getTime() : null;
    let effectiveStatus = session.status;
    if (effectiveStatus === 'ACTIVE' && expiresAtMs && now > expiresAtMs) {
      effectiveStatus = 'EXPIRED';
    }
    
    const attendingToday = !!todayCheckIn;
    
    const progress = {
      kind: plan.durationUnit === 'HOURS' ? 'HOURLY' : plan.dayCountingMode || 'SINGLE_DAY',
      daysUsed: session.daysUsed,
      daysTotal: plan.durationUnit === 'DAYS' ? plan.durationValue : null,
      daysRemaining: plan.durationUnit === 'DAYS' ? Math.max(0, plan.durationValue - (session.daysUsed || 0)) : null,
      remainingSeconds: expiresAtMs ? Math.max(0, Math.floor((expiresAtMs - now) / 1000)) : null,
      attendingToday,
      displayText: plan.durationUnit === 'HOURS' ? 'Hourly session' : `Day ${session.daysUsed || 1} of ${plan.durationValue}`,
    };

    mappedSession = {
      id: session.id,
      status: session.status,
      effectiveStatus,
      plan,
      voucherId: session.voucherId,
      purchaseId: session.purchaseSessionId,
      startedAt: session.startedAt.toISOString(),
      startBusinessDate: session.startBusinessDate,
      expiresAt: session.expiresAt?.toISOString() ?? null,
      currentAccessEndsAt: todayCheckIn?.accessEndsAt?.toISOString() ?? session.expiresAt?.toISOString() ?? null,
      shortenedFromMinutes: session.shortenedFromMinutes ?? null,
      terminatedAt: session.terminatedAt?.toISOString() ?? null,
      terminationReason: session.terminationReason ?? null,
      progress,
    };
  }

  const result = {
    serverNow: serverNow.toISOString(),
    session: mappedSession,
    todayCheckIn: todayCheckIn ? {
      id: todayCheckIn.id,
      usageSessionId: todayCheckIn.usageSessionId,
      businessDate: todayCheckIn.businessDate,
      checkedInAt: todayCheckIn.checkedInAt.toISOString(),
      accessEndsAt: todayCheckIn.accessEndsAt.toISOString(),
      closingAt: todayCheckIn.closingAt.toISOString(),
    } : null,
    unusedVoucherCount: Number(voucherCountRow?.count || 0),
  };

  try {
    ActiveSessionResponse.parse(result);
    console.log("Validation SUCCESS!");
  } catch (e) {
    console.error("Validation FAILED:", e);
  }
  process.exit(0);
}

main().catch(console.error);
