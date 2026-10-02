/** Saved copy of plan terms at purchase creation (§2.1, §5.7). */
export interface PlanSnapshot {
  planId: string;
  title: string;
  icon: string;
  color: string;
  priceKobo: number;
  currency: 'NGN';
  durationValue: number;
  durationUnit: 'HOURS' | 'DAYS';
  dayCountingMode: 'CONSECUTIVE_DAYS' | 'ATTENDANCE_DAYS' | null;
  perks: { key: string; label: string }[];
}

/** Receiving account and reference shown to the customer at purchase creation. */
export interface PaymentInstructionSnapshot {
  destinationId: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  paymentReference: string;
  amountKobo: number;
  currency: 'NGN';
}
