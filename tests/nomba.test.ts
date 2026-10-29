import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  extractIncomingFields,
  nombaHashingPayload,
  verifyNombaSignature,
  type NombaWebhookBody,
} from '../src/lib/nomba.js';

describe('Nomba Webhook & Payment Integration', () => {
  const secret = 'test-nomba-webhook-secret';
  const timestamp = '1730198400000';

  const samplePayload: NombaWebhookBody = {
    event_type: 'payment_success',
    requestId: 'req-12345',
    data: {
      merchant: {
        userId: 'user-merchant-1',
        walletId: 'wallet-merchant-1',
      },
      transaction: {
        transactionId: 'TXN-987654321',
        type: 'TRANSFER',
        time: '2026-10-29T10:00:00.000Z',
        responseCode: '00',
        transactionAmount: 5000,
        narration: 'Payment for pass MGT-ABC123',
      },
      customer: {
        senderName: 'John Doe',
        accountNumber: '0123456789',
        bankName: 'GTBank',
        bankCode: '058',
      },
      order: {
        orderReference: 'MGT-ABC123',
        paymentMethod: 'TRANSFER',
      },
    },
  };

  it('computes hashing payload in exact Nomba format', () => {
    const payload = nombaHashingPayload(samplePayload, timestamp);
    expect(payload).toBe(
      'payment_success:req-12345:user-merchant-1:wallet-merchant-1:TXN-987654321:TRANSFER:2026-10-29T10:00:00.000Z:00:1730198400000',
    );
  });

  it('handles null responseCode properly in hashing payload', () => {
    const body: NombaWebhookBody = {
      event_type: 'payment_success',
      requestId: 'req-1',
      data: {
        transaction: {
          responseCode: 'null',
        },
      },
    };
    const payload = nombaHashingPayload(body, timestamp);
    expect(payload).toContain(':::');
  });

  it('verifies valid signature successfully', () => {
    const payloadStr = nombaHashingPayload(samplePayload, timestamp);
    const validSignature = createHmac('sha256', secret).update(payloadStr).digest('base64');

    const result = verifyNombaSignature(samplePayload, timestamp, validSignature, secret);
    expect(result).toBe(true);
  });

  it('rejects invalid or tampered signatures', () => {
    const invalidSignature = 'invalid-base64-signature==';
    const result = verifyNombaSignature(samplePayload, timestamp, invalidSignature, secret);
    expect(result).toBe(false);

    // Tampered payload with valid-looking signature
    const tamperedPayload: NombaWebhookBody = {
      ...samplePayload,
      event_type: 'payment_failed',
    };
    const payloadStr = nombaHashingPayload(samplePayload, timestamp);
    const signature = createHmac('sha256', secret).update(payloadStr).digest('base64');
    expect(verifyNombaSignature(tamperedPayload, timestamp, signature, secret)).toBe(false);
  });

  it('rejects if signature, timestamp, or secret are missing', () => {
    expect(verifyNombaSignature(samplePayload, null, 'sig', secret)).toBe(false);
    expect(verifyNombaSignature(samplePayload, timestamp, null, secret)).toBe(false);
    expect(verifyNombaSignature(samplePayload, timestamp, 'sig', '')).toBe(false);
  });

  it('extracts incoming fields correctly', () => {
    const fields = extractIncomingFields(samplePayload);
    expect(fields.transactionId).toBe('TXN-987654321');
    expect(fields.eventType).toBe('payment_success');
    expect(fields.amount).toBe(5000);
    expect(fields.orderReference).toBe('MGT-ABC123');
    expect(fields.narration).toBe('Payment for pass MGT-ABC123');
    expect(fields.senderName).toBe('John Doe');
    expect(fields.senderAccountNumber).toBe('0123456789');
    expect(fields.senderBankName).toBe('GTBank');
    expect(fields.paidAt?.toISOString()).toBe('2026-10-29T10:00:00.000Z');
  });
});
