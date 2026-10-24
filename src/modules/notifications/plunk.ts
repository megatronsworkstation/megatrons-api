import { z } from 'zod';
import { config } from '../../config/index.js';
import { env, isProd } from '../../config/env.js';
import { sha256Hex } from '../../lib/crypto.js';
import { normalizeEmail } from '../../lib/normalize.js';

export interface TransactionalEmail {
  to: string;
  subject: string;
  html: string;
}
export interface MailAcceptance {
  providerId: string | null;
  alreadyAccepted: boolean;
}
export interface NotificationSender {
  send(email: TransactionalEmail, eventKey: string): Promise<MailAcceptance>;
}

/** Fixed safe codes only: provider bodies can echo codes, tokens and addresses. */
export class MailError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly retryAfterSeconds = 0,
  ) {
    super(code);
  }
}

const Acceptance = z.object({
  success: z.literal(true),
  data: z.object({
    emails: z
      .array(
        z.object({ email: z.string().min(1).max(200), contact: z.object({ email: z.string() }) }),
      )
      .length(1),
  }),
});
const Failure = z.object({
  success: z.literal(false),
  error: z.object({
    code: z.string(),
    statusCode: z.number().optional(),
    details: z
      .object({
        key: z.string().optional(),
        originalRequest: z.string().optional(),
        originalStatusCode: z.number().nullable().optional(),
      })
      .optional(),
  }),
});

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new MailError('MAIL_ACCEPTANCE_UNKNOWN', true);
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 65_536) throw new MailError('MAIL_ACCEPTANCE_UNKNOWN', true);
      parts.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function retryAfter(value: string | null) {
  if (!value) return 0;
  const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.min(86_400, Math.max(0, Math.ceil(seconds))) : 0;
}

/** Single-recipient send, with the same project-scoped key for every attempt. */
export class PlunkSender implements NotificationSender {
  constructor(
    private readonly settings: {
      apiUrl: string;
      apiKey: string;
      from: { name: string; email: string };
      replyTo?: string;
      requireHttps?: boolean;
    },
  ) {}

  async send(email: TransactionalEmail, eventKey: string): Promise<MailAcceptance> {
    let url: URL;
    try {
      url = new URL(this.settings.apiUrl);
    } catch {
      throw new MailError('MAIL_CONFIG_INVALID', false);
    }
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (this.settings.requireHttps && url.protocol !== 'https:') ||
      !this.settings.apiKey.startsWith('sk_')
    ) {
      throw new MailError('MAIL_CONFIG_INVALID', false);
    }
    url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/send`;
    const key = `megatron:${sha256Hex(eventKey)}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${this.settings.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          to: email.to,
          from: this.settings.from,
          subject: email.subject,
          body: email.html,
          ...(this.settings.replyTo ? { reply: this.settings.replyTo } : {}),
        }),
      });
    } catch {
      throw new MailError('MAIL_TIMEOUT_OR_NETWORK', true);
    }
    let data: unknown;
    try {
      data = await boundedJson(response);
    } catch {
      data = undefined;
    }
    const accepted = Acceptance.safeParse(data);
    if (
      response.ok &&
      accepted.success &&
      normalizeEmail(accepted.data.data.emails[0]!.contact.email) === normalizeEmail(email.to)
    ) {
      return { providerId: accepted.data.data.emails[0]!.email, alreadyAccepted: false };
    }
    const failure = Failure.safeParse(data);
    if (response.status === 409) {
      const details = failure.success ? failure.data.error.details : undefined;
      if (
        failure.success &&
        failure.data.error.code === 'IDEMPOTENCY_KEY_REUSED' &&
        details?.key === key &&
        details.originalRequest === 'POST /v1/send'
      ) {
        const original = details.originalStatusCode;
        if (typeof original === 'number' && original >= 200 && original < 300) {
          return { providerId: null, alreadyAccepted: true };
        }
        if (original === null) throw new MailError('MAIL_IDEMPOTENCY_IN_FLIGHT', true);
      }
      // A reused key with a recorded 5xx may have partly completed. Never mint a new key.
      throw new MailError('MAIL_IDEMPOTENCY_UNKNOWN_OUTCOME', false);
    }
    const status =
      response.ok && failure.success ? (failure.data.error.statusCode ?? 500) : response.status;
    if (status === 429)
      throw new MailError(
        'MAIL_RATE_LIMITED',
        true,
        retryAfter(response.headers.get('retry-after')),
      );
    if (status === 408 || status >= 500) throw new MailError('MAIL_PROVIDER_UNAVAILABLE', true);
    if (!response.ok || failure.success) throw new MailError('MAIL_REJECTED', false);
    throw new MailError('MAIL_ACCEPTANCE_UNKNOWN', true);
  }
}

export function notificationSender(): NotificationSender | null {
  if (!env.PLUNK_API_KEY) return null;
  return new PlunkSender({
    apiUrl: env.PLUNK_API_URL,
    apiKey: env.PLUNK_API_KEY,
    from: config.email.from,
    replyTo: config.email.replyTo,
    requireHttps: isProd,
  });
}
