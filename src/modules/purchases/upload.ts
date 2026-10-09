import type { Request, Response } from 'express';
import multer from 'multer';
import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';
import { sha256Hex } from '../../lib/crypto.js';

// The multipart contract on main must fit the hosting request limit, including headers.
export const MULTIPART_MAX_BYTES = Math.min(config.uploads.maxBytes, 4_000_000);
const parse = multer({
  storage: multer.memoryStorage(),
  // Busboy emits limits on reaching them, including the final multipart boundary.
  limits: { fileSize: MULTIPART_MAX_BYTES + 1, files: 1, fields: 0, parts: 2, fieldNameSize: 32 },
}).single('file');

export interface ReceiptFile {
  data: Buffer;
  filename: string;
  contentType: 'image/jpeg' | 'image/png' | 'application/pdf';
  checksum: string;
}

export async function parseReceipt(req: Request, res: Response): Promise<ReceiptFile> {
  if (!req.is('multipart/form-data')) {
    throw new AppError('VALIDATION_ERROR', 'Send a multipart receipt in the file field.', { 'body.file': ['Required'] });
  }
  const size = Number(req.get('content-length'));
  if (Number.isFinite(size) && size > MULTIPART_MAX_BYTES + 65_536) {
    throw new AppError('PAYLOAD_TOO_LARGE', `Receipts may be at most ${MULTIPART_MAX_BYTES} bytes.`);
  }
  try {
    await new Promise<void>((resolve, reject) => parse(req, res, (error) => error ? reject(error) : resolve()));
  } catch (error) {
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
      throw new AppError('PAYLOAD_TOO_LARGE', `Receipts may be at most ${MULTIPART_MAX_BYTES} bytes.`);
    }
    throw new AppError('VALIDATION_ERROR', 'Upload exactly one file field and no additional fields.');
  }
  const file = req.file;
  if (!file?.buffer.length) throw new AppError('VALIDATION_ERROR', 'A nonempty receipt file is required.');
  const data = file.buffer;
  if (data.length > MULTIPART_MAX_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', `Receipts may be at most ${MULTIPART_MAX_BYTES} bytes.`);
  const contentType = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? 'image/png' : data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
      ? 'image/jpeg' : data.subarray(0, 5).toString('ascii') === '%PDF-' ? 'application/pdf' : null;
  if (!contentType || !config.uploads.allowedTypes.includes(contentType) || file.mimetype !== contentType) {
    throw new AppError('VALIDATION_ERROR', 'Receipt bytes must match an allowed JPEG, PNG or PDF content type.', {
      'body.file': ['Unsupported or mismatched receipt content.'],
    });
  }
  const filename = Array.from(file.originalname.split(/[\\/]/).at(-1)!)
    .filter((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127).slice(0, 200).join('') || 'receipt';
  return { data, filename, contentType, checksum: sha256Hex(data) };
}
