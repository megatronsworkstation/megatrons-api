import { eq } from 'drizzle-orm';
import type { Executor } from '../../db/client.js';
import { authAccounts } from '../../db/schema/index.js';
import type { SessionUser } from '../auth/session.js';

export async function toMe(db: Executor, user: SessionUser) {
  const providers = await db.select({ provider: authAccounts.provider }).from(authAccounts).where(eq(authAccounts.userId, user.id));
  return {
    id: user.id, name: user.name, email: user.email,
    emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null, phone: user.phone,
    role: user.type, status: user.status, profileComplete: !!user.name,
    linkedProviders: providers.some((p) => p.provider === 'GOOGLE') ? ['GOOGLE' as const] : [],
    createdAt: user.createdAt.toISOString(),
  };
}
