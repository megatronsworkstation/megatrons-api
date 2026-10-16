import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';
import { config } from '../config/index.js';
import { AppError } from './errors.js';

export class ReceiptStorage {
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
      throw new AppError('INTERNAL_ERROR', 'Receipt storage is unavailable. Please retry.');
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
  async download(key: string, contentType: string, filename: string | null) {
    const client = this.client();
    const safe = (filename ?? 'receipt').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
    try {
      const seconds = Math.min(config.uploads.downloadUrlTtlSeconds, 900);
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: key,
          ResponseContentType: contentType,
          ResponseContentDisposition: `attachment; filename="${safe}"`,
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
export const receiptStorage = new ReceiptStorage();
