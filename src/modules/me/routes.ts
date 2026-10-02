import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { authAccounts } from '../../db/schema/index.js';
import type { ApiRouter } from '../../http/route.js';
import type { SessionUser } from '../auth/session.js';
import { ChallengeAck, ChangeEmailBody, Me, UpdateMeBody } from './schemas.js';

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
    profileComplete: !!user.name,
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
    description: 'Setting `name` completes the profile for new customers.',
    tags: ['Profile'],
    auth: 'user',
    body: UpdateMeBody,
    response: { status: 200, description: 'Updated profile', schema: Me },
  });

  api.route({
    method: 'post',
    path: '/me/email',
    operationId: 'requestEmailChange',
    summary: 'Start a verified email change',
    description:
      'Sends an OTP and magic link to the new address. The old address stays active until verification; then all sessions are revoked and the old address is notified (§6.3).',
    tags: ['Profile'],
    auth: 'user',
    body: ChangeEmailBody,
    response: { status: 202, description: 'Challenge sent', schema: ChallengeAck },
    errors: ['EMAIL_UNDELIVERABLE', 'RATE_LIMITED', 'INVALID_STATE'],
  });
}
