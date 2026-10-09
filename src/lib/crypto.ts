import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { env } from '../config/env.js';

/** Keyed hash for tokens, OTPs and voucher codes. Domain-separated by `purpose`. */
export function keyedHash(purpose: string, value: string): string {
  return createHmac('sha256', env.HASH_SECRET).update(`${purpose}:${value}`).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function randomDigits(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += randomInt(0, 10).toString();
  return out;
}

// Crockford base32 without I, L, O, U: unambiguous when read aloud or typed by staff.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function randomCode(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  return out;
}

/** Voucher code like `MGV-7K3Q-9PXA-2D4M` (60 bits of entropy). */
export function generateVoucherCode(): string {
  const raw = randomCode(12);
  return `MGV-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

/** Normalizes staff input: case-insensitive, ignores spaces/dashes, maps look-alikes. */
export function normalizeVoucherCode(input: string): string {
  let code = input.toUpperCase().replace(/[\s-]/g, '');
  if (code.length === 15 && code.startsWith('MGV')) code = code.slice(3);
  return code.replace(/O/g, '0').replace(/[IL]/g, '1');
}

export const voucherCodeHash = (code: string) => keyedHash('voucher', normalizeVoucherCode(code));

const key = () => Buffer.from(env.VOUCHER_ENCRYPTION_KEY, 'base64');

/** AES-256-GCM. Output: base64url(iv | tag | ciphertext). */
export function encrypt(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url');
}

export function decrypt(payload: string): string {
  const buf = Buffer.from(payload, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}
