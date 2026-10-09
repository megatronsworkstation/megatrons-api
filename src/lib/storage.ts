import { createHmac } from 'node:crypto';
import { config } from '../config/index.js';
import { env, isProd } from '../config/env.js';
import { sha256Hex } from './crypto.js';
import { AppError } from './errors.js';

export interface StorageConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle: boolean;
}

const encode = (value: string) => encodeURIComponent(Buffer.from(value, 'utf8').toString('utf8'))
  .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest();
const amzDate = (now: Date) => now.toISOString().replace(/[:-]|\.\d{3}/g, '');

/** Narrow SigV4 adapter: private PUT/DELETE and short-lived, signed GETs. */
export class S3ReceiptStorage {
  constructor(private readonly settings: StorageConfig) {}

  private objectUrl(key: string): URL {
    const url = new URL(this.settings.endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new AppError('STORAGE_UNAVAILABLE', 'Receipt storage is not configured correctly.');
    }
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(this.settings.bucket)
      || key.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
      throw new AppError('STORAGE_UNAVAILABLE', 'Receipt storage is not configured correctly.');
    }
    const prefix = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (this.settings.forcePathStyle) prefix.push(this.settings.bucket);
    else url.hostname = `${this.settings.bucket}.${url.hostname}`;
    url.pathname = `/${[...prefix, ...key.split('/')].map(encode).join('/')}`;
    return url;
  }

  private signature(canonicalRequest: string, now: Date): { signature: string; scope: string; date: string } {
    const date = amzDate(now);
    const day = date.slice(0, 8);
    const scope = `${day}/${this.settings.region}/s3/aws4_request`;
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${this.settings.secretAccessKey}`, day),
      this.settings.region), 's3'), 'aws4_request');
    const value = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha256Hex(canonicalRequest)}`;
    return { signature: hmac(signingKey, value).toString('hex'), scope, date };
  }

  signRequest(method: 'PUT' | 'DELETE' | 'GET', key: string, body: Buffer,
    extraHeaders: Record<string, string> = {}, now = new Date()) {
    const url = this.objectUrl(key);
    const hash = sha256Hex(body);
    const headers: Record<string, string> = {
      ...extraHeaders,
      host: url.host,
      'x-amz-content-sha256': hash,
      'x-amz-date': amzDate(now),
      ...(this.settings.sessionToken ? { 'x-amz-security-token': this.settings.sessionToken } : {}),
    };
    const names = Object.keys(headers).sort();
    const canonicalHeaders = names.map((name) => `${name}:${headers[name]!.trim().replace(/\s+/g, ' ')}\n`).join('');
    const signedHeaders = names.join(';');
    const canonical = `${method}\n${url.pathname}\n\n${canonicalHeaders}\n${signedHeaders}\n${hash}`;
    const signed = this.signature(canonical, now);
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.settings.accessKeyId}/${signed.scope},SignedHeaders=${signedHeaders},Signature=${signed.signature}`;
    return { url: url.toString(), headers };
  }

  private async send(method: 'PUT' | 'DELETE', key: string, body: Buffer, headers: Record<string, string>) {
    const signed = this.signRequest(method, key, body, headers);
    try {
      const response = await fetch(signed.url, {
        method,
        headers: signed.headers,
        ...(method === 'PUT' ? { body: new Uint8Array(body) } : {}),
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Storage request failed');
    } catch {
      // Provider responses and signed URLs can contain credentials; never log them.
      throw new AppError('STORAGE_UNAVAILABLE', 'Receipt storage is temporarily unavailable. Retry shortly.');
    }
  }

  async put(key: string, data: Buffer, contentType: string) {
    await this.send('PUT', key, data, {
      'content-type': contentType,
      'content-length': String(data.length),
    });
  }

  async delete(key: string) {
    await this.send('DELETE', key, Buffer.alloc(0), {});
  }

  presignGet(key: string, ttl: number, overrides: Record<string, string> = {}, now = new Date()) {
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 604_800) {
      throw new AppError('STORAGE_UNAVAILABLE', 'Receipt download expiry is not configured correctly.');
    }
    const url = this.objectUrl(key);
    const scope = `${amzDate(now).slice(0, 8)}/${this.settings.region}/s3/aws4_request`;
    const query: Record<string, string> = {
      ...overrides,
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.settings.accessKeyId}/${scope}`,
      'X-Amz-Date': amzDate(now),
      'X-Amz-Expires': String(ttl),
      'X-Amz-SignedHeaders': 'host',
      ...(this.settings.sessionToken ? { 'X-Amz-Security-Token': this.settings.sessionToken } : {}),
    };
    const canonicalQuery = Object.entries(query).map(([name, value]) => [encode(name), encode(value)])
      .sort(([a], [b]) => a! < b! ? -1 : a! > b! ? 1 : 0)
      .map(([name, value]) => `${name}=${value}`).join('&');
    const canonical = `GET\n${url.pathname}\n${canonicalQuery}\nhost:${url.host}\n\nhost\nUNSIGNED-PAYLOAD`;
    const { signature } = this.signature(canonical, now);
    url.search = `${canonicalQuery}&X-Amz-Signature=${signature}`;
    return { url: url.toString(), expiresAt: new Date(now.getTime() + ttl * 1000).toISOString() };
  }

  download(key: string, contentType: string, filename: string | null) {
    const safeName = Array.from(filename ?? 'receipt')
      .filter((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127).slice(0, 200).join('');
    return this.presignGet(key, Math.min(config.uploads.downloadUrlTtlSeconds, 604_800), {
      'response-content-type': contentType,
      'response-content-disposition': `attachment; filename="receipt"; filename*=UTF-8''${encode(safeName || 'receipt')}`,
      'response-cache-control': 'private, no-store',
    });
  }
}

export function receiptStorage(): S3ReceiptStorage {
  if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY
    || (isProd && new URL(env.S3_ENDPOINT).protocol !== 'https:')) {
    throw new AppError('STORAGE_UNAVAILABLE', 'Receipt storage is not configured.');
  }
  return new S3ReceiptStorage({
    endpoint: env.S3_ENDPOINT, bucket: env.S3_BUCKET, region: env.S3_REGION,
    accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    sessionToken: env.S3_SESSION_TOKEN, forcePathStyle: env.S3_FORCE_PATH_STYLE,
  });
}
