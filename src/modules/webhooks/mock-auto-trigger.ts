import { randomUUID, createHmac } from 'node:crypto';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { nombaHashingPayload, type NombaWebhookBody } from '../../lib/nomba.js';
import { reconcileOrderWithTransfer } from './nomba.js';
import { getDb } from '../../db/client.js';
import { nombaEvents, nombaIncomingPayments } from '../../db/schema/index.js';
import { waitUntil } from '@vercel/functions';

/**
 * Automatically triggers a simulated Nomba webhook 10 seconds after checkout
 * when NOMBA_MOCK_AUTO_VERIFY is enabled.
 */
export function scheduleMockAutoVerification({
  orderReference,
  amountKobo,
  delayMs = 10_000,
}: {
  orderReference: string;
  amountKobo: number;
  delayMs?: number;
}) {
  const isEnabled = env.NOMBA_MOCK_AUTO_VERIFY || process.env.NOMBA_MOCK_AUTO_VERIFY === 'true';
  if (!isEnabled) {
    return;
  }

  logger.info(
    { orderReference, amountKobo, delayMs },
    '[Mock Nomba] Scheduling automated 10-second webhook simulation',
  );

  const task = new Promise<void>((resolve) => {
    setTimeout(async () => {
      try {
        await executeMockWebhook({ orderReference, amountKobo });
      } catch (err) {
        logger.error({ err, orderReference }, '[Mock Nomba] Auto-verification failed');
      } finally {
        resolve();
      }
    }, delayMs);
  });

  try {
    waitUntil(task);
  } catch {
    // Outside Vercel serverless environment, the timer continues normally in Node.js
  }
}

export async function executeMockWebhook({
  orderReference,
  amountKobo,
}: {
  orderReference: string;
  amountKobo: number;
}) {
  const amountNaira = amountKobo / 100;
  const transactionId = `txn_auto_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
  const timestamp = new Date().toISOString();
  const secret = env.NOMBA_WEBHOOK_SECRET || process.env.NOMBA_WEBHOOK_SECRET || 'test-nomba-webhook-secret';

  const payload: NombaWebhookBody = {
    event_type: 'payment_success',
    requestId: randomUUID(),
    data: {
      merchant: {
        userId: 'm_user_mock',
        walletId: 'm_wallet_mock',
      },
      transaction: {
        transactionId,
        type: 'transfer',
        time: timestamp,
        responseCode: '',
        transactionAmount: amountNaira,
        narration: `Bank Transfer payment for ${orderReference}`,
      },
      customer: {
        senderName: 'Nomba Auto Mock Tester',
        accountNumber: '0123456789',
        bankName: 'Test Bank PLC',
        bankCode: '058',
      },
      order: {
        orderReference,
        paymentMethod: 'bank_transfer',
      },
    },
  };

  const hashString = nombaHashingPayload(payload, timestamp);
  const signature = createHmac('sha256', secret).update(hashString).digest('base64');

  logger.info({ orderReference, transactionId }, '[Mock Nomba] Executing automated transfer verification');

  // Try HTTP webhook delivery if local/deployed server is reachable
  const apiUrl = env.API_URL || process.env.API_URL || 'http://localhost:4000';
  let deliveredViaHttp = false;

  try {
    const res = await fetch(`${apiUrl}/v1/webhooks/nomba`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'nomba-signature': signature,
        'nomba-timestamp': timestamp,
      },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      deliveredViaHttp = true;
      logger.info({ orderReference, status: res.status }, '[Mock Nomba] HTTP webhook delivery succeeded');
    }
  } catch (httpErr) {
    logger.debug({ httpErr }, '[Mock Nomba] Direct HTTP delivery skipped/failed, applying directly via DB');
  }

  // If HTTP delivery didn't complete, execute the database write + event emission directly
  if (!deliveredViaHttp) {
    const db = getDb();
    const raw = JSON.stringify(payload);

    await db.insert(nombaEvents).values({
      eventType: 'payment_success',
      transactionId,
      status: null,
      amount: Math.round(amountNaira),
      receivedSignature: signature.slice(0, 200),
      signatureValid: true,
      processed: true,
      raw: raw.slice(0, 2048),
    });

    await db
      .insert(nombaIncomingPayments)
      .values({
        transactionId,
        eventType: 'payment_success',
        transactionType: 'transfer',
        amount: Math.round(amountNaira),
        senderName: 'Nomba Auto Mock Tester',
        senderAccountNumber: '0123456789',
        senderBankName: 'Test Bank PLC',
        senderBankCode: '058',
        orderReference,
        narration: `Bank Transfer payment for ${orderReference}`,
        paidAt: new Date(),
      })
      .onConflictDoUpdate({
        target: nombaIncomingPayments.transactionId,
        set: { lastSeenAt: new Date() },
      });

    await reconcileOrderWithTransfer(orderReference, transactionId, amountKobo);
  }
}
