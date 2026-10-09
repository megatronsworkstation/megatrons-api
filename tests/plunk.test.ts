import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/lib/crypto.js';
import { MailError, PlunkSender } from '../src/modules/notifications/plunk.js';
import { renderNotification } from '../src/modules/notifications/templates.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const sender = () => new PlunkSender({ apiUrl: 'https://mail.test.invalid', apiKey: 'sk_test_only',
  from: { name: 'Megatron', email: 'from@example.com' }, replyTo: 'support@example.com', requireHttps: true });
const email = { to: 'ada@example.com', subject: 'Your voucher', html: '<p>MGV-EXAMPLE</p>' };
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers });
const accepted = () => json({ success: true, data: { emails: [{ contact: { email: email.to }, email: 'provider-message-id' }] } });

describe('Plunk transactional adapter (mocked HTTP)', () => {
  it('sends one recipient, an explicit sender and reply, and a stable key without persistent contact secrets', async () => {
    const fetch = vi.fn().mockImplementation(async () => accepted());
    vi.stubGlobal('fetch', fetch);
    const client = sender();
    expect(await client.send(email, 'voucher-issued:123')).toEqual({ providerId: 'provider-message-id', alreadyAccepted: false });
    await client.send(email, 'voucher-issued:123');
    const [url, init] = fetch.mock.calls[0]! as [URL, RequestInit];
    expect(url.toString()).toBe('https://mail.test.invalid/v1/send');
    expect(init.redirect).toBe('error');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer sk_test_only', 'Idempotency-Key': `megatron:${sha256Hex('voucher-issued:123')}` });
    expect(fetch.mock.calls[1]![1].headers).toEqual(init.headers);
    expect(JSON.parse(init.body as string)).toEqual({ to: email.to, from: { name: 'Megatron', email: 'from@example.com' },
      subject: email.subject, body: email.html, reply: 'support@example.com' });
  });

  it('requires evidence of earlier acceptance for a reused key; in-flight and 5xx outcomes differ', async () => {
    const event = 'voucher-issued:known';
    const conflict = (status: number | null, originalRequest = 'POST /v1/send') => json({ success: false,
      error: { code: 'IDEMPOTENCY_KEY_REUSED', details: { key: `megatron:${sha256Hex(event)}`, originalRequest, originalStatusCode: status } } }, 409);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(conflict(200)).mockResolvedValueOnce(conflict(null))
      .mockResolvedValueOnce(conflict(500)).mockResolvedValueOnce(conflict(200, 'POST /v1/track')));
    expect(await sender().send(email, event)).toEqual({ providerId: null, alreadyAccepted: true });
    await expect(sender().send(email, event)).rejects.toMatchObject({ code: 'MAIL_IDEMPOTENCY_IN_FLIGHT', retryable: true });
    await expect(sender().send(email, event)).rejects.toMatchObject({ code: 'MAIL_IDEMPOTENCY_UNKNOWN_OUTCOME', retryable: false });
    await expect(sender().send(email, event)).rejects.toMatchObject({ code: 'MAIL_IDEMPOTENCY_UNKNOWN_OUTCOME', retryable: false });
  });

  it('honours throttling and rejects embedded errors, incomplete acceptance and mismatched recipient proof', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(json({ success: false, error: { code: 'RATE_LIMITED' } }, 429, { 'Retry-After': '125' }))
      .mockResolvedValueOnce(json({ success: false, error: { code: 'VALIDATION_ERROR', statusCode: 422, message: 'secret token' } }))
      .mockResolvedValueOnce(json({ success: true, data: { emails: [] } }))
      .mockResolvedValueOnce(json({ success: true, data: { emails: [{ contact: { email: 'other@example.com' }, email: 'id' }] } })));
    await expect(sender().send(email, 'one')).rejects.toMatchObject({ code: 'MAIL_RATE_LIMITED', retryable: true, retryAfterSeconds: 125 });
    await expect(sender().send(email, 'two')).rejects.toMatchObject({ message: 'MAIL_REJECTED', retryable: false });
    await expect(sender().send(email, 'three')).rejects.toMatchObject({ code: 'MAIL_ACCEPTANCE_UNKNOWN' });
    await expect(sender().send(email, 'four')).rejects.toMatchObject({ code: 'MAIL_ACCEPTANCE_UNKNOWN' });
  });

  it('bounds response size and sanitizes network errors without following redirects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('https://secret-token.invalid'))
      .mockResolvedValueOnce(new Response('x'.repeat(65_537))));
    await expect(sender().send(email, 'one')).rejects.toEqual(new MailError('MAIL_TIMEOUT_OR_NETWORK', true));
    await expect(sender().send(email, 'two')).rejects.toMatchObject({ code: 'MAIL_ACCEPTANCE_UNKNOWN' });
    const invalid = new PlunkSender({ apiUrl: 'http://unsafe.invalid', apiKey: 'sk_test', from: { name: 'Test', email: 'from@example.com' }, requireHttps: true });
    await expect(invalid.send(email, 'three')).rejects.toMatchObject({ code: 'MAIL_CONFIG_INVALID', retryable: false });
  });
});

describe('transactional templates', () => {
  it('escapes customer, plan, reason and support text and uses a fragment for Google invitations', () => {
    const common = { to: email.to, name: '<script>bad</script>', dashboardUrl: 'https://web.example.com/dashboard', supportEmail: '<unsafe>' };
    const rejection = renderNotification({ ...common, content: { kind: 'PURCHASE_REJECTED', plan: '<Plan>', reason: '<img onerror=bad>' } });
    expect(rejection.html).not.toContain('<script>');
    expect(rejection.html).toContain('&lt;img onerror=bad&gt;');
    const invitation = renderNotification({ ...common, content: { kind: 'ACCOUNT_INVITATION',
      url: 'https://web.example.com/invite#token=test', expiresAt: new Date('2026-10-02T19:00:00Z') } });
    expect(invitation.html).toContain('/invite#token=test');
    expect(invitation.html).toContain('20:00 WAT');
    expect(invitation.html).toContain('verified Google sign-in');
  });
});
