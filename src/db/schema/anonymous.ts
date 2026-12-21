import { index, integer, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id } from './_shared.js';

/**
 * Unauthenticated anonymous messages (questions, suggestions, feedback).
 * No user_id, email, session token, or IP address is ever stored here.
 *
 * Long entries (over 100 chars) can be optionally chained together up to 5 parts
 * within 1 hour using an opaque chain token whose keyed hash is stored per row.
 */
export const anonymousMessages = pgTable(
  'anonymous_messages',
  {
    id: id(),
    /** Root message id for the thread (equals `id` for part 1). */
    threadId: uuid('thread_id').notNull(),
    /** Immediately preceding message id in the chain (null for part 1). */
    parentId: uuid('parent_id'),
    partNumber: integer('part_number').notNull().default(1),
    message: text('message').notNull(),
    /** Keyed SHA-256 hash of the opaque chain token issued with this part. */
    chainTokenHash: text('chain_token_hash').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('anonymous_messages_thread_idx').on(t.threadId, t.partNumber),
    index('anonymous_messages_created_idx').on(t.createdAt),
  ],
);
