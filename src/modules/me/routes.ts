import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { users } from '../../db/schema/index.js';
import type { ApiRouter } from '../../http/route.js';
import { toMe } from './profile.js';
import { Me, UpdateMeBody } from './schemas.js';

export function registerMeRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/me',
    operationId: 'getMe',
    summary: "Caller's profile, role and account status",
    tags: ['Profile'],
    auth: 'user',
    response: { status: 200, description: 'Profile', schema: Me },
    handler: async ({ auth }) => toMe(getDb(), auth!.user),
  });

  api.route({
    method: 'patch',
    path: '/me',
    operationId: 'updateMe',
    summary: 'Update name and phone',
    description: 'Setting `name` completes the profile. Phone is optional and can be cleared with null.',
    tags: ['Profile'],
    auth: 'user',
    body: UpdateMeBody,
    response: { status: 200, description: 'Updated profile', schema: Me },
    handler: async ({ auth, body }) => {
      const db = getDb();
      const [updated] = await db.update(users)
        .set({
          name: body.name ?? undefined,
          phone: body.phone
        })
        .where(eq(users.id, auth!.user.id))
        .returning();

      return toMe(db, updated || auth!.user);
    }
  });
}
