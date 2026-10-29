import type { Request, Response } from 'express';
import { and, eq, ilike, sql } from 'drizzle-orm';
import { env } from '../../config/env.js';
import { getDb } from '../../db/client.js';
import {
  nombaEvents,
  nombaIncomingPayments,
  purchaseSessions,
  users,
} from '../../db/schema/index.js';
import { emitAdminEvent, emitCustomerEvent } from '../../lib/events.js';
import { logger } from '../../lib/logger.js';
import {
  extractIncomingFields,
  verifyNombaSignature,
  type NombaWebhookBody,
} from '../../lib/nomba.js';
import { verifyNombaTransaction } from '../../lib/nomba-api.js';

export async function handleNombaWebhook(req: Request, res: Response) {
  // Nomba dashboard pings the URL with GET when registering
  if (req.method === 'GET') {
    return res.status(200).json({ ok: true });
  }

  const signature = req.headers['nomba-signature'] as string | undefined;
  const timestamp = req.headers['nomba-timestamp'] as string | undefined;

  let body: NombaWebhookBody = {};
  try {
    body = typeof req.body === 'object' && req.body !== null ? req.body : JSON.parse(req.body);
  } catch {
    body = {};
  }

  // Unsigned => Nomba validation ping / health check.
  if (!signature) {
    return res.status(200).json({ received: true });
  }

  const secret = env.NOMBA_WEBHOOK_SECRET || process.env.NOMBA_WEBHOOK_SECRET || '';
  if (!secret) {
    logger.warn('Nomba webhook secret not configured');
    return res.status(500).json({ error: 'webhook secret not configured' });
  }

  const signatureValid = verifyNombaSignature(body, timestamp ?? null, signature, secret);
  if (!signatureValid) {
    logger.warn({ signature, timestamp }, 'Invalid Nomba webhook signature');
    return res.status(401).json({ error: 'invalid signature' });
  }

  const f = extractIncomingFields(body);
  const db = getDb();
  const raw = JSON.stringify(body);

  // Store delivery audit
  try {
    await db.insert(nombaEvents).values({
      eventType: f.eventType,
      transactionId: f.transactionId,
      status: null,
      amount: f.amount != null ? Math.round(f.amount) : null,
      receivedSignature: signature.slice(0, 200),
      signatureValid: true,
      processed: false,
      raw: raw.slice(0, 2048),
    });
  } catch (err) {
    logger.error({ err }, 'Failed to record nomba_events audit row');
  }

  // Handle successful incoming payment
  if (f.eventType === 'payment_success' && f.transactionId) {
    try {
      // Authoritative verification directly from Nomba API
      let verifiedAmountKobo: number | null = null;
      let authoritativeAmount: number | null = null;

      try {
        const verified = await verifyNombaTransaction(f.transactionId);
        if (verified.found && verified.successful && verified.amount != null) {
          authoritativeAmount = verified.amount;
          verifiedAmountKobo = Math.round(verified.amount * 100);
        } else {
          logger.warn(
            { transactionId: f.transactionId, verified },
            'Authoritative Nomba check returned unsuccessful, falling back to webhook payload amount',
          );
          if (f.amount != null) {
            authoritativeAmount = f.amount;
            verifiedAmountKobo = Math.round(f.amount * 100);
          }
        }
      } catch (verifyErr) {
        logger.warn(
          { verifyErr, transactionId: f.transactionId },
          'Nomba direct verification call failed, falling back to webhook payload amount',
        );
        if (f.amount != null) {
          authoritativeAmount = f.amount;
          verifiedAmountKobo = Math.round(f.amount * 100);
        }
      }

      const amountToRecord = authoritativeAmount ?? f.amount ?? null;

      // Upsert into incoming transfers inbox
      await db
        .insert(nombaIncomingPayments)
        .values({
          transactionId: f.transactionId,
          eventType: f.eventType,
          transactionType: f.transactionType,
          amount: amountToRecord != null ? Math.round(amountToRecord) : null,
          senderName: f.senderName,
          senderAccountNumber: f.senderAccountNumber,
          senderBankName: f.senderBankName,
          senderBankCode: f.senderBankCode,
          orderReference: f.orderReference,
          narration: f.narration,
          paidAt: f.paidAt,
        })
        .onConflictDoUpdate({
          target: nombaIncomingPayments.transactionId,
          set: { lastSeenAt: new Date() },
        });

      // Match to pending order
      let matchedRef: string | null = null;
      if (f.orderReference) {
        matchedRef = f.orderReference.trim();
      } else if (f.narration) {
        const match = f.narration.match(/\b(MGT-[A-Za-z0-9-]+)\b/i);
        if (match && match[1]) {
          matchedRef = match[1].trim();
        }
      }

      if (matchedRef && verifiedAmountKobo != null) {
        await reconcileOrderWithTransfer(
          matchedRef,
          f.transactionId,
          verifiedAmountKobo,
        );
      }
    } catch (err) {
      logger.error({ err, transactionId: f.transactionId }, 'Error processing Nomba payment');
      return res.status(500).json({ error: 'storage or processing failed' });
    }
  }

  return res.status(200).json({ received: true });
}

export async function reconcileOrderWithTransfer(
  paymentReference: string,
  transactionId: string,
  verifiedAmountKobo: number,
) {
  const db = getDb();

  // Find pending purchase sessions matching this reference
  const pendingOrders = await db
    .select()
    .from(purchaseSessions)
    .where(
      and(
        ilike(purchaseSessions.paymentReference, paymentReference),
        eq(purchaseSessions.status, 'PENDING_VERIFICATION'),
      ),
    );

  if (pendingOrders.length === 0) {
    logger.info(
      { paymentReference, transactionId },
      'No pending purchases currently match reference',
    );
    return false;
  }

  const totalExpectedKobo = pendingOrders.reduce((sum, r) => sum + r.expectedAmountKobo, 0);
  if (verifiedAmountKobo < totalExpectedKobo) {
    logger.warn(
      { paymentReference, totalExpectedKobo, verifiedAmountKobo },
      'Transfer amount is less than total order expected amount',
    );
    return false;
  }

  const p = pendingOrders[0]!;
  const destination = p.paymentInstructionSnapshot.destinationId;
  const now = new Date();

  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`payment:${destination}:${transactionId}`}, 0))`,
    );

    await tx
      .update(purchaseSessions)
      .set({
        status: 'VERIFIED',
        reviewedAt: now,
        reviewedBy: null,
        verifiedPaymentReference: transactionId,
        verifiedPaymentDestinationId: destination,
        verifiedAmountKobo: sql`${purchaseSessions.expectedAmountKobo}`,
      })
      .where(
        and(
          eq(purchaseSessions.userId, p.userId),
          eq(purchaseSessions.paymentReference, p.paymentReference),
          eq(purchaseSessions.status, 'PENDING_VERIFICATION'),
        ),
      );

    await tx
      .update(users)
      .set({ lastVerifiedPurchaseAt: now })
      .where(eq(users.id, p.userId));

    await tx
      .update(nombaIncomingPayments)
      .set({
        reconciledAt: now,
        reconciledPaymentReference: p.paymentReference,
      })
      .where(eq(nombaIncomingPayments.transactionId, transactionId));

    await emitAdminEvent(tx, 'PURCHASE_VERIFIED', {
      purchaseId: p.id,
      userId: p.userId,
      paymentReference: p.paymentReference,
      status: 'VERIFIED',
    });

    await emitCustomerEvent(tx, {
      userId: p.userId,
      type: 'PURCHASE_VERIFIED',
      payload: {
        purchaseId: p.id,
        paymentReference: p.paymentReference,
        status: 'VERIFIED',
        planTitle: p.planSnapshot.title,
      },
    });
  });

  logger.info(
    { paymentReference, transactionId, count: pendingOrders.length },
    'Successfully verified order via Nomba webhook',
  );
  return true;
}
