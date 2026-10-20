import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { authAccounts, users } from '../../db/schema/index.js';
import type { ApiRouter } from '../../http/route.js';
import type { SessionUser } from '../auth/session.js';
import { Me, UpdateMeBody } from './schemas.js';
import { registerCustomerEventRoutes } from './events.js';

export async function toMe(user: SessionUser) {
  const providers = await getDb()
    .select({ provider: authAccounts.provider })
    .from(authAccounts)
    .where(eq(authAccounts.userId, user.id));
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
    phone: user.phone,
    role: user.type,
    status: user.status,
    profileComplete: !!user.name && !!user.phone,
    linkedProviders: providers.map((p) => p.provider),
    createdAt: user.createdAt.toISOString(),
  };
}

export function registerMeRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/me',
    operationId: 'getMe',
    summary: "Caller's profile, role and account status",
    tags: ['Profile'],
    auth: 'user',
    response: { status: 200, description: 'Profile', schema: Me },
    handler: async ({ auth }) => toMe(auth!.user),
  });

  api.route({
    method: 'patch',
    path: '/me',
    operationId: 'updateMe',
    summary: 'Update name and phone',
    description: 'Setting `name` and `phone` completes the profile for new customers.',
    tags: ['Profile'],
    auth: 'user',
    body: UpdateMeBody,
    response: { status: 200, description: 'Updated profile', schema: Me },
    handler: async ({ auth, body }) => {
      const db = getDb();
      const [updated] = await db.update(users)
        .set({
          name: body.name ?? undefined,
          phone: body.phone ?? undefined
        })
        .where(eq(users.id, auth!.user.id))
        .returning();
      
      return toMe(updated || auth!.user);
    }
  });

  registerCustomerEventRoutes(api);
}

