import { z } from 'zod';
import type { ApiRouter } from '../../http/route.js';
import {
  BusinessDate,
  Email,
  Id,
  IdParams,
  page,
  PageQuery,
  ReasonBody,
  Timestamp,
  UserRole,
  UserStatus,
} from '../../http/schemas.js';
import { Name, Phone } from '../me/schemas.js';

export const AdminUser = z
  .object({
    id: Id,
    name: z.string().nullable(),
    email: z.string(),
    emailVerifiedAt: Timestamp.nullable(),
    phone: z.string().nullable(),
    role: UserRole,
    status: UserStatus,
    suspendedAt: Timestamp.nullable(),
    suspensionReason: z.string().nullable(),
    deactivatedAt: Timestamp.nullable(),
    lastPurchaseAt: Timestamp.nullable(),
    lastVerifiedPurchaseAt: Timestamp.nullable(),
    hasActiveSession: z.boolean(),
    pendingEmailChange: z.string().nullable(),
    createdAt: Timestamp,
  })
  .meta({ id: 'AdminUser' });

export const ListUsersQuery = PageQuery.extend({
  search: z.string().trim().max(100).optional().meta({ description: 'Name, email or phone' }),
  status: UserStatus.optional(),
  role: UserRole.optional(),
  joinedFrom: BusinessDate.optional(),
  joinedTo: BusinessDate.optional(),
  lastPurchaseFrom: BusinessDate.optional(),
  lastPurchaseTo: BusinessDate.optional(),
  sort: z.enum(['createdAt', 'lastPurchaseAt', 'name']).default('createdAt'),
});

export const AddUserBody = z.object({
  name: Name,
  email: Email,
  phone: Phone.optional(),
  sendInvitation: z.boolean().default(false),
});

export const UpdateUserBody = z
  .object({ name: Name.optional(), phone: Phone.nullable().optional(), email: Email.optional() })
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field')
  .meta({ description: 'An email change starts verified address-change handling (§9.1)' });

export function registerAdminUserRoutes(api: ApiRouter) {
  const tags = ['Admin · Customers'];

  api.route({
    method: 'get',
    path: '/users',
    operationId: 'listUsers',
    summary: 'Search customers',
    description:
      '`lastPurchaseAt` is the latest first-receipt submission; abandoned purchase starts do not count.',
    tags,
    auth: 'admin',
    query: ListUsersQuery,
    response: { status: 200, description: 'Users', schema: page(AdminUser) },
    handler: async (ctx) => {
      const { getDb } = await import('../../db/client.js');
      const db = getDb();
      const { users } = await import('../../db/schema/users.js');
      const { usageSessions } = await import('../../db/schema/sessions.js');
      const { eq, or, ilike, desc } = await import('drizzle-orm');

      const search = ctx.query?.search;
      let whereClause: any = undefined;
      if (search) {
        whereClause = or(
          ilike(users.name, `%${search}%`),
          ilike(users.email, `%${search}%`),
          ilike(users.phone, `%${search}%`)
        );
      }

      const limit = ctx.query?.limit || 50;
      const rows = await db
        .select()
        .from(users)
        .where(whereClause)
        .orderBy(desc(users.createdAt))
        .limit(limit + 1);

      const activeSessions = await db
        .select({ userId: usageSessions.userId })
        .from(usageSessions)
        .where(eq(usageSessions.status, 'ACTIVE'));
      const activeUserIds = new Set(activeSessions.map((s) => s.userId));

      const items = rows.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        emailVerifiedAt: u.emailVerifiedAt?.toISOString() ?? null,
        phone: u.phone,
        role: u.type,
        status: u.status,
        suspendedAt: u.suspendedAt?.toISOString() ?? null,
        suspensionReason: u.suspensionReason ?? null,
        deactivatedAt: u.deactivatedAt?.toISOString() ?? null,
        lastPurchaseAt: u.lastPurchaseAt?.toISOString() ?? null,
        lastVerifiedPurchaseAt: u.lastVerifiedPurchaseAt?.toISOString() ?? null,
        hasActiveSession: activeUserIds.has(u.id),
        pendingEmailChange: null,
        createdAt: u.createdAt.toISOString(),
      }));

      return {
        items,
        nextCursor: null,
      } as any;
    },
  });

  api.route({
    method: 'get',
    path: '/users/:id',
    operationId: 'getUser',
    summary: 'Get a customer',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'User', schema: AdminUser },
    errors: ['NOT_FOUND'],
  });

  api.route({
    method: 'post',
    path: '/users',
    operationId: 'addUser',
    summary: 'Create a customer account',
    description:
      'Always creates a USER. Admin roles are provisioned via the restricted seed process (§2.2). The customer claims the account by verifying the email.',
    tags,
    auth: 'admin',
    body: AddUserBody,
    response: { status: 201, description: 'Created', schema: AdminUser },
    errors: ['INVALID_STATE', 'EMAIL_UNDELIVERABLE'],
  });

  api.route({
    method: 'patch',
    path: '/users/:id',
    operationId: 'updateUser',
    summary: 'Update customer profile fields',
    tags,
    auth: 'admin',
    params: IdParams,
    body: UpdateUserBody,
    response: { status: 200, description: 'Updated', schema: AdminUser },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'EMAIL_UNDELIVERABLE'],
  });

  api.route({
    method: 'post',
    path: '/users/:id/suspend',
    operationId: 'suspendUser',
    summary: 'Suspend: block login and check-in',
    description:
      'Revokes all logins. Usage deadlines keep running; terminate the session separately if needed (§9.1).',
    tags,
    auth: 'admin',
    params: IdParams,
    body: ReasonBody,
    response: { status: 200, description: 'Suspended', schema: AdminUser },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'FORBIDDEN'],
  });

  api.route({
    method: 'post',
    path: '/users/:id/reactivate',
    operationId: 'reactivateUser',
    summary: 'Restore access',
    tags,
    auth: 'admin',
    params: IdParams,
    body: ReasonBody,
    response: { status: 200, description: 'Reactivated', schema: AdminUser },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
  });

  api.route({
    method: 'post',
    path: '/users/:id/deactivate',
    operationId: 'deleteUser',
    summary: "Deactivate (the spec's deleteUser)",
    description: 'Revokes login access and keeps every referenced record.',
    tags,
    auth: 'admin',
    params: IdParams,
    body: ReasonBody,
    response: { status: 200, description: 'Deactivated', schema: AdminUser },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'FORBIDDEN'],
  });
}
