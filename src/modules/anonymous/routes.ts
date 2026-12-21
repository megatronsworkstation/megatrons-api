import { timingSafeEqual } from 'node:crypto';
import { asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { getDb } from '../../db/client.js';
import { anonymousMessages } from '../../db/schema/anonymous.js';
import type { ApiRouter } from '../../http/route.js';
import { page } from '../../http/schemas.js';
import { keyedHash, randomToken } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { hitRateLimit } from '../../lib/rate-limit.js';
import {
  ANONYMOUS_CHAIN_TTL_MS,
  ANONYMOUS_MAX_PARTS,
  AnonymousThread,
  ListAnonymousQuery,
  SubmitAnonymousBody,
  SubmitAnonymousResponse,
} from './schemas.js';

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_MAX_SUBMISSIONS = 20;

const hashChainToken = (token: string) => keyedHash('anonymous_chain', token);

function tokensMatch(expectedHash: string, providedToken: string): boolean {
  const actualHash = Buffer.from(hashChainToken(providedToken));
  const expected = Buffer.from(expectedHash);
  return actualHash.length === expected.length && timingSafeEqual(actualHash, expected);
}

export function registerAnonymousRoutes(api: ApiRouter) {
  api.route({
    method: 'post',
    path: '/anonymous',
    operationId: 'submitAnonymousMessage',
    summary: 'Submit an anonymous message',
    description:
      'Public, unauthenticated endpoint. Messages are capped at 125 characters. Senders can optionally chain up to 4 parts within 1 hour using the returned chainToken.',
    tags: ['Anonymous'],
    auth: 'public',
    body: SubmitAnonymousBody,
    response: { status: 201, description: 'Saved anonymously', schema: SubmitAnonymousResponse },
    errors: ['VALIDATION_ERROR', 'NOT_FOUND', 'INVALID_STATE', 'RATE_LIMITED'],
    handler: async ({ req, body }) => {
      const db = getDb();
      const ipKey = keyedHash('anonymous_rl', req.ip || 'unknown');
      await hitRateLimit(db, `anon:${ipKey}`, RATE_LIMIT_MAX_SUBMISSIONS, RATE_LIMIT_WINDOW_MS);

      const now = new Date();
      const messageId = uuidv7();
      let threadId = messageId;
      let parentId: string | null = null;
      let partNumber = 1;

      if (body.continueFrom) {
        const [parent] = await db
          .select()
          .from(anonymousMessages)
          .where(eq(anonymousMessages.id, body.continueFrom.id));

        if (!parent || !tokensMatch(parent.chainTokenHash, body.continueFrom.chainToken)) {
          throw new AppError(
            'INVALID_STATE',
            'Could not continue that message. Please start a new message.',
          );
        }

        if (now.getTime() - parent.createdAt.getTime() > ANONYMOUS_CHAIN_TTL_MS) {
          throw new AppError(
            'INVALID_STATE',
            'This message chain has expired (chains stay open for 1 hour). Please start a new message.',
          );
        }

        if (parent.partNumber >= ANONYMOUS_MAX_PARTS) {
          throw new AppError(
            'INVALID_STATE',
            `You've reached the maximum of ${ANONYMOUS_MAX_PARTS} chained messages.`,
          );
        }

        threadId = parent.threadId;
        parentId = parent.id;
        partNumber = parent.partNumber + 1;
      }

      const chainToken = randomToken(24);
      const [inserted] = await db
        .insert(anonymousMessages)
        .values({
          id: messageId,
          threadId,
          parentId,
          partNumber,
          message: body.message,
          chainTokenHash: hashChainToken(chainToken),
          createdAt: now,
        })
        .returning({
          id: anonymousMessages.id,
          threadId: anonymousMessages.threadId,
          partNumber: anonymousMessages.partNumber,
          createdAt: anonymousMessages.createdAt,
        });

      const chainExpiresAt =
        inserted!.partNumber < ANONYMOUS_MAX_PARTS
          ? new Date(inserted!.createdAt.getTime() + ANONYMOUS_CHAIN_TTL_MS).toISOString()
          : null;

      return {
        id: inserted!.id,
        threadId: inserted!.threadId,
        partNumber: inserted!.partNumber,
        maxParts: ANONYMOUS_MAX_PARTS,
        chainToken,
        chainExpiresAt,
        createdAt: inserted!.createdAt.toISOString(),
      };
    },
  });
}

export function registerAdminAnonymousRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/anonymous',
    operationId: 'adminListAnonymousMessages',
    summary: 'List anonymous messages grouped by thread',
    description: 'Returns newest threads first, with chained parts ordered from part 1 onward.',
    tags: ['Admin · Anonymous'],
    auth: 'admin',
    query: ListAnonymousQuery,
    response: { status: 200, description: 'Anonymous threads', schema: page(AnonymousThread) },
    handler: async ({ query }) => {
      const db = getDb();
      const limit = query.limit;

      const latestByThread = db
        .select({
          threadId: anonymousMessages.threadId,
          lastMessageAt: sql<Date>`max(${anonymousMessages.createdAt})`.as('last_message_at'),
          firstMessageAt: sql<Date>`min(${anonymousMessages.createdAt})`.as('first_message_at'),
        })
        .from(anonymousMessages)
        .groupBy(anonymousMessages.threadId)
        .as('latest_by_thread');

      let cursorDate: Date | undefined;
      if (query.cursor) {
        const parsed = new Date(query.cursor);
        if (!Number.isNaN(parsed.getTime())) cursorDate = parsed;
      }

      const threadRows = await db
        .select({
          threadId: latestByThread.threadId,
          lastMessageAt: latestByThread.lastMessageAt,
          firstMessageAt: latestByThread.firstMessageAt,
        })
        .from(latestByThread)
        .where(cursorDate ? lt(latestByThread.lastMessageAt, cursorDate) : undefined)
        .orderBy(desc(latestByThread.lastMessageAt))
        .limit(limit + 1);

      const hasMore = threadRows.length > limit;
      const pageThreads = hasMore ? threadRows.slice(0, limit) : threadRows;

      if (pageThreads.length === 0) {
        return { items: [], nextCursor: null };
      }

      const threadIds = pageThreads.map((t) => t.threadId);
      const partsRows = await db
        .select({
          id: anonymousMessages.id,
          threadId: anonymousMessages.threadId,
          partNumber: anonymousMessages.partNumber,
          message: anonymousMessages.message,
          createdAt: anonymousMessages.createdAt,
        })
        .from(anonymousMessages)
        .where(inArray(anonymousMessages.threadId, threadIds))
        .orderBy(asc(anonymousMessages.partNumber), asc(anonymousMessages.createdAt));

      const grouped = new Map<string, typeof partsRows>();
      for (const row of partsRows) {
        const list = grouped.get(row.threadId) ?? [];
        list.push(row);
        grouped.set(row.threadId, list);
      }

      const items = pageThreads.map((t) => {
        const parts = grouped.get(t.threadId) ?? [];
        return {
          threadId: t.threadId,
          partCount: parts.length,
          createdAt: new Date(t.firstMessageAt).toISOString(),
          lastMessageAt: new Date(t.lastMessageAt).toISOString(),
          parts: parts.map((p) => ({
            id: p.id,
            partNumber: p.partNumber,
            message: p.message,
            createdAt: p.createdAt.toISOString(),
          })),
        };
      });

      const last = pageThreads[pageThreads.length - 1]!;
      return {
        items,
        nextCursor: hasMore ? new Date(last.lastMessageAt).toISOString() : null,
      };
    },
  });
}
