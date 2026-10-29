import { createHmac, timingSafeEqual } from 'node:crypto';

// Shape of the bits of a Nomba webhook payload we read. Everything is optional —
// events vary, and we never trust the wire.
export interface NombaWebhookBody {
  event_type?: string;
  requestId?: string;
  data?: {
    merchant?: { userId?: string; walletId?: string };
    transaction?: {
      transactionId?: string;
      type?: string;
      time?: string;
      responseCode?: string;
      transactionAmount?: number;
      narration?: string;
    };
    customer?: {
      senderName?: string;
      accountNumber?: string;
      bankName?: string;
      bankCode?: string;
    };
    order?: { orderReference?: string; paymentMethod?: string };
  };
}

// Nomba doesn't sign the raw body — it signs a colon-joined string of specific
// fields plus the `nomba-timestamp` header, HMAC-SHA256 with the webhook's
// signing key, base64-encoded. Confirmed against developer.nomba.com webhooks docs.
export function nombaHashingPayload(body: NombaWebhookBody, timestamp: string): string {
  const m = body.data?.merchant ?? {};
  const t = body.data?.transaction ?? {};
  let responseCode = t.responseCode ?? '';
  if (responseCode === 'null') responseCode = '';
  return [
    body.event_type ?? '',
    body.requestId ?? '',
    m.userId ?? '',
    m.walletId ?? '',
    t.transactionId ?? '',
    t.type ?? '',
    t.time ?? '',
    responseCode,
    timestamp,
  ].join(':');
}

// Canonical incoming-transfer fields from a payment_success event.
export interface NombaIncomingFields {
  transactionId: string | null;
  eventType: string | null;
  transactionType: string | null;
  amount: number | null;
  senderName: string | null;
  senderAccountNumber: string | null;
  senderBankName: string | null;
  senderBankCode: string | null;
  orderReference: string | null;
  narration: string | null;
  paidAt: Date | null;
}

export function extractIncomingFields(body: NombaWebhookBody): NombaIncomingFields {
  const t = body.data?.transaction ?? {};
  const c = body.data?.customer ?? {};
  const o = body.data?.order ?? {};
  const time = t.time ? new Date(t.time) : null;
  return {
    transactionId: t.transactionId ?? null,
    eventType: body.event_type ?? null,
    transactionType: t.type ?? null,
    amount: typeof t.transactionAmount === 'number' ? t.transactionAmount : null,
    senderName: c.senderName ?? null,
    senderAccountNumber: c.accountNumber ?? null,
    senderBankName: c.bankName ?? null,
    senderBankCode: c.bankCode ?? null,
    orderReference: o.orderReference ?? null,
    narration: t.narration ?? null,
    paidAt: time && !isNaN(time.getTime()) ? time : null,
  };
}

// Constant-time verification of the nomba-signature header.
export function verifyNombaSignature(
  body: NombaWebhookBody,
  timestamp: string | null,
  signature: string | null,
  secret: string,
): boolean {
  if (!signature || !timestamp || !secret) return false;
  const computed = createHmac('sha256', secret)
    .update(nombaHashingPayload(body, timestamp))
    .digest('base64');
  const a = Buffer.from(computed);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
