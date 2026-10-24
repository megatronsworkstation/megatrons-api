import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createClient } from '@supabase/supabase-js';
import { env } from '../config/env.js';
import { config } from '../config/index.js';
import { AppError } from './errors.js';

export interface SignedDownload {
  url: string;
  expiresAt: string;
}

/** A private store for receipt files. Both drivers behave the same to the routes. */
export interface ReceiptStore {
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Removes many objects. A key that is already gone counts as deleted. */
  deleteMany(keys: string[]): Promise<{ deleted: string[]; failed: string[] }>;
  /** Short-lived attachment link; NOT_FOUND when the object does not exist. */
  download(key: string, contentType: string, filename: string | null): Promise<SignedDownload>;
}

const unavailable = () =>
  new AppError('INTERNAL_ERROR', 'Receipt storage is unavailable. Please retry.');
const missing = () =>
  new AppError(
    'NOT_FOUND',
    'The receipt file was never stored. Ask the customer to upload it again.',
  );
const ttlSeconds = () => Math.min(config.uploads.downloadUrlTtlSeconds, 900);
const safeFilename = (filename: string | null) =>
  (filename ?? 'receipt').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
const chunks = <T>(items: T[], size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );

export class S3ReceiptStore implements ReceiptStore {
  private client() {
    if (!env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
      throw new AppError('INTERNAL_ERROR', 'Private receipt storage is not configured.');
    }
    return new S3Client({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      maxAttempts: 2,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
      requestHandler: { requestTimeout: 10_000, connectionTimeout: 5_000 },
    });
  }
  async put(key: string, bytes: Buffer, contentType: string) {
    const client = this.client();
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: key,
          Body: bytes,
          ContentType: contentType,
          CacheControl: 'private, no-store',
        }),
      );
    } catch {
      throw unavailable();
    } finally {
      client.destroy();
    }
  }
  async delete(key: string) {
    const client = this.client();
    try {
      await client.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
    } finally {
      client.destroy();
    }
  }
  async deleteMany(keys: string[]) {
    const deleted: string[] = [];
    const failed: string[] = [];
    if (!keys.length) return { deleted, failed };
    const client = this.client();
    try {
      // DeleteObjects takes up to 1000 keys and reports missing keys as deleted.
      for (const batch of chunks(keys, 1000)) {
        try {
          const res = await client.send(
            new DeleteObjectsCommand({
              Bucket: env.S3_BUCKET,
              Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: false },
            }),
          );
          const errors = new Set((res.Errors ?? []).map((e) => e.Key));
          for (const key of batch) (errors.has(key) ? failed : deleted).push(key);
        } catch {
          failed.push(...batch);
        }
      }
    } finally {
      client.destroy();
    }
    return { deleted, failed };
  }
  async download(key: string, contentType: string, filename: string | null) {
    const client = this.client();
    try {
      // Receipts created before storage existed have a key but no object.
      try {
        await client.send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
      } catch (error) {
        if (error instanceof NotFound) throw missing();
        throw unavailable();
      }
      const seconds = ttlSeconds();
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: key,
          ResponseContentType: contentType,
          ResponseContentDisposition: `attachment; filename="${safeFilename(filename)}"`,
          ResponseCacheControl: 'private, no-store',
        }),
        { expiresIn: seconds },
      );
      return { url, expiresAt: new Date(Date.now() + seconds * 1000).toISOString() };
    } finally {
      client.destroy();
    }
  }
}

/** Supabase Storage through supabase-js with the service role key (server-side only). */
export class SupabaseReceiptStore implements ReceiptStore {
  private bucket() {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY || !env.SUPABASE_RECEIPTS_BUCKET) {
      throw new AppError('INTERNAL_ERROR', 'Private receipt storage is not configured.');
    }
    return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    }).storage.from(env.SUPABASE_RECEIPTS_BUCKET);
  }
  async put(key: string, bytes: Buffer, contentType: string) {
    const { error } = await this.bucket().upload(key, bytes, {
      contentType,
      cacheControl: '0',
      upsert: false,
    });
    if (error) throw unavailable();
  }
  async delete(key: string) {
    const { error } = await this.bucket().remove([key]);
    if (error) throw unavailable();
  }
  async deleteMany(keys: string[]) {
    const deleted: string[] = [];
    const failed: string[] = [];
    // remove() takes up to 1000 paths; paths that do not exist are skipped, not errors.
    for (const batch of chunks(keys, 1000)) {
      const { error } = await this.bucket().remove(batch);
      (error ? failed : deleted).push(...batch);
    }
    return { deleted, failed };
  }
  async download(key: string, _contentType: string, filename: string | null) {
    const bucket = this.bucket();
    const found = await bucket.exists(key);
    if (found.error && found.data !== false) throw unavailable();
    if (!found.data) throw missing();
    const seconds = ttlSeconds();
    // `download` makes Storage answer with Content-Disposition: attachment.
    const { data, error } = await bucket.createSignedUrl(key, seconds, {
      download: safeFilename(filename),
    });
    if (error || !data) throw unavailable();
    return {
      url: data.signedUrl,
      expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
    };
  }
}

const drivers = { s3: new S3ReceiptStore(), supabase: new SupabaseReceiptStore() };

/** The store the routes use. RECEIPT_STORAGE picks the driver (S3 when unset). */
export class ReceiptStorage implements ReceiptStore {
  driver(): ReceiptStore {
    return drivers[env.RECEIPT_STORAGE ?? 's3'];
  }
  put(key: string, bytes: Buffer, contentType: string) {
    return this.driver().put(key, bytes, contentType);
  }
  delete(key: string) {
    return this.driver().delete(key);
  }
  deleteMany(keys: string[]) {
    return this.driver().deleteMany(keys);
  }
  download(key: string, contentType: string, filename: string | null) {
    return this.driver().download(key, contentType, filename);
  }
}
export const receiptStorage = new ReceiptStorage();
