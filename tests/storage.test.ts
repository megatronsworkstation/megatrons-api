import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/lib/crypto.js';
import { S3ReceiptStorage, type StorageConfig } from '../src/lib/storage.js';

// Public AWS documentation fixtures, not credentials for an account.
const settings: StorageConfig = {
  endpoint: 'https://s3.amazonaws.com', bucket: 'examplebucket', region: 'us-east-1',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  forcePathStyle: false,
};
const now = new Date('2013-05-24T00:00:00.000Z');
afterEach(() => vi.unstubAllGlobals());

describe('private receipt storage signing', () => {
  it('matches the published AWS header-signing example', () => {
    const signed = new S3ReceiptStorage(settings).signRequest('GET', 'test.txt', Buffer.alloc(0), { range: 'bytes=0-9' }, now);
    expect(signed.url).toBe('https://examplebucket.s3.amazonaws.com/test.txt');
    expect(signed.headers.authorization).toContain('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  });

  it('matches the published AWS presigned-GET example', () => {
    const signed = new S3ReceiptStorage(settings).presignGet('test.txt', 86400, {}, now);
    const url = new URL(signed.url);
    expect(url.searchParams.get('X-Amz-Signature')).toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
    expect(signed.expiresAt).toBe('2013-05-25T00:00:00.000Z');
  });

  it('signs the actual uploaded bytes, path prefix and temporary credential token', async () => {
    const storage = new S3ReceiptStorage({ ...settings, endpoint: 'https://storage.example.com/storage/v1/s3',
      forcePathStyle: true, sessionToken: 'temporary/token' });
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const bytes = Buffer.from('receipt contents');
    await storage.put('receipts/one/file name.png', bytes, 'image/png');
    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://storage.example.com/storage/v1/s3/examplebucket/receipts/one/file%20name.png');
    expect(options).toMatchObject({ method: 'PUT', redirect: 'error' });
    expect(options.headers).toMatchObject({ 'x-amz-content-sha256': sha256Hex(bytes), 'x-amz-security-token': 'temporary/token' });
    expect(Buffer.from(options.body as Uint8Array)).toEqual(bytes);
    const download = new URL(storage.download('receipts/one/file name.png', 'image/png', 'invoice\r\n.png').url);
    expect(download.searchParams.get('response-content-disposition')).toContain('attachment;');
    expect(download.searchParams.get('response-content-disposition')).not.toMatch(/[\r\n]/);
    expect(download.searchParams.get('response-content-type')).toBe('image/png');
    expect(download.searchParams.get('X-Amz-Security-Token')).toBe('temporary/token');
  });

  it('sanitizes provider failures and refuses redirect responses', async () => {
    const storage = new S3ReceiptStorage(settings);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('secret provider detail', { status: 403 })));
    await expect(storage.put('receipts/test.png', Buffer.from('data'), 'image/png')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example' } })));
    await expect(storage.put('receipts/test.png', Buffer.from('data'), 'image/png')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('signed URL and credentials'); }));
    await expect(storage.delete('receipts/test.png')).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  });
});
