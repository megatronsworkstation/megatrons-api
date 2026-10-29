import {
  changeRole,
  createCustomer,
  getAdminUser,
  updateCustomer,
  changeStatus,
  listUsers,
} from './user-service.js';
import { z } from 'zod';
import type { ApiRouter } from '../../http/route.js';
import {
  BusinessDate,
  Email,
  Id,
  IdParams,
  page,
  PageQuery,
  Reason,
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
    sessionsCount: z.number().int().nonnegative().default(0),
    totalSpendKobo: z.number().int().nonnegative().default(0),
    lastVisitAt: Timestamp.nullable().default(null),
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

export const ChangeRoleBody = z.object({
  role: UserRole.meta({ description: 'ADMIN makes the account staff; USER removes staff access' }),
  reason: Reason,
});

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
    handler: async ({ query }) => listUsers(query),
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
    handler: async ({ params }) => getAdminUser(params.id),
  });

  api.route({
    method: 'post',
    path: '/users',
    operationId: 'addUser',
    summary: 'Create a customer account',
    description:
      'Always creates a USER; make an existing account staff with changeUserRole. The customer claims the account by verifying the email.',
    tags,
    auth: 'admin',
    body: AddUserBody,
    response: { status: 201, description: 'Created', schema: AdminUser },
    errors: ['INVALID_STATE', 'EMAIL_UNDELIVERABLE'],
    handler: createCustomer,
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
    handler: updateCustomer,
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
    handler: async (ctx) => changeStatus(ctx, 'suspend'),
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
    handler: async (ctx) => changeStatus(ctx, 'reactivate'),
  });

  api.route({
    method: 'post',
    path: '/users/:id/role',
    operationId: 'changeUserRole',
    summary: 'Make an existing account staff, or remove staff access',
    description: [
      'The change applies on the next request: staff routes check the role every time. The reason is kept in the audit log.',
      'You cannot change your own role, and the BOOTSTRAP_ADMIN_EMAIL account always stays staff.',
    ].join('\n\n'),
    tags,
    auth: 'admin',
    params: IdParams,
    body: ChangeRoleBody,
    response: { status: 200, description: 'Role updated', schema: AdminUser },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'FORBIDDEN'],
    handler: changeRole,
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
    handler: async (ctx) => changeStatus(ctx, 'deactivate'),
  });
}
