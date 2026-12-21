import { z } from 'zod';
import { Id, PageQuery, Timestamp } from '../../http/schemas.js';

export const ANONYMOUS_MAX_CHARS = 100;
export const ANONYMOUS_MAX_PARTS = 5;
export const ANONYMOUS_CHAIN_TTL_MS = 60 * 60 * 1000; // 1 hour

export const SubmitAnonymousBody = z
  .object({
    message: z
      .string()
      .trim()
      .min(1, 'Please enter a message before sending.')
      .max(ANONYMOUS_MAX_CHARS, `Messages can be up to ${ANONYMOUS_MAX_CHARS} characters.`),
    continueFrom: z
      .object({
        id: Id,
        chainToken: z.string().min(16).max(128),
      })
      .optional(),
  })
  .meta({ id: 'SubmitAnonymousBody' });

export const SubmitAnonymousResponse = z
  .object({
    id: Id,
    threadId: Id,
    partNumber: z.number().int().min(1).max(ANONYMOUS_MAX_PARTS),
    maxParts: z.number().int().positive(),
    /** Opaque token allowing the sender to optionally chain the next part within 1 hour. */
    chainToken: z.string(),
    /** When the option to chain another part expires (null once partNumber === maxParts). */
    chainExpiresAt: Timestamp.nullable(),
    createdAt: Timestamp,
  })
  .meta({ id: 'SubmitAnonymousResponse' });

export const AnonymousMessagePart = z
  .object({
    id: Id,
    partNumber: z.number().int().min(1),
    message: z.string(),
    createdAt: Timestamp,
  })
  .meta({ id: 'AnonymousMessagePart' });

export const AnonymousThread = z
  .object({
    threadId: Id,
    partCount: z.number().int().min(1),
    createdAt: Timestamp,
    lastMessageAt: Timestamp,
    parts: z.array(AnonymousMessagePart),
  })
  .meta({ id: 'AnonymousThread' });

export const ListAnonymousQuery = PageQuery.pick({ limit: true, cursor: true });
