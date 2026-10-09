import { z } from 'zod';
import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { Accepted, BusinessDate, Email, Id, IdParams, page, PageQuery, ReasonBody, Timestamp, UserRole, UserStatus } from '../../http/schemas.js';
import { validateDateRanges } from '../../lib/list-filters.js';
import { Name, Phone } from '../me/schemas.js';
import { getAdminUser, listAdminUsers } from './user-read.js';
import { addCustomer, changeCustomerStatus, inviteCustomer, updateCustomer } from './user-service.js';

export const AdminUser = z.object({
  id: Id, name: z.string().nullable(), email: z.string(), emailVerifiedAt: Timestamp.nullable(),
  phone: z.string().nullable(), role: UserRole, status: UserStatus,
  suspendedAt: Timestamp.nullable(), suspensionReason: z.string().nullable(),
  deactivatedAt: Timestamp.nullable(), deactivationReason: z.string().nullable(),
  lastPurchaseAt: Timestamp.nullable(), lastVerifiedPurchaseAt: Timestamp.nullable(),
  hasActiveSession: z.boolean(), googleLinked: z.boolean(),
  invitation: z.object({ id: Id, expiresAt: Timestamp }).nullable(),
  pendingEmailChange: z.null().meta({ description: 'Legacy field; Google-only authentication has no pending email challenge' }),
  createdAt: Timestamp,
}).meta({ id: 'AdminUser' });

export const ListUsersQuery = PageQuery.extend({
  search: z.string().trim().max(100).refine((value) => !value.includes('\0')).optional().meta({ description: 'Name, email or phone' }),
  status: UserStatus.optional(), role: UserRole.optional(),
  joinedFrom: BusinessDate.optional(), joinedTo: BusinessDate.optional(),
  lastPurchaseFrom: BusinessDate.optional(), lastPurchaseTo: BusinessDate.optional(),
  sort: z.enum(['createdAt', 'lastPurchaseAt', 'name']).default('createdAt'),
}).superRefine(validateDateRanges(['joinedFrom', 'joinedTo'], ['lastPurchaseFrom', 'lastPurchaseTo']));
const CustomerName = Name.refine((value) => !value.includes('\0'));
export const AddUserBody = z.object({
  name: CustomerName, email: Email, phone: Phone.optional(), sendInvitation: z.boolean().default(true),
}).strict();
export const UpdateUserBody = z.object({ name: CustomerName.optional(), phone: Phone.nullable().optional() }).strict()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field')
  .meta({ description: 'Updates contact profile fields. Email and Google identity are read-only in this admin API.' });
const StatusReason = ReasonBody.extend({ reason: ReasonBody.shape.reason.refine((value) => !value.includes('\0')) }).strict();

export function registerAdminUserRoutes(api: ApiRouter) {
  const tags = ['Admin · Customers'];
  api.route({
    method: 'get', path: '/users', operationId: 'listUsers', summary: 'Search customers',
    description: 'lastPurchaseAt is the latest first-receipt submission. Nullable name/purchase-date sorting places nulls last. Admin roles are visible but managed through restricted provisioning.',
    tags, auth: 'admin', query: ListUsersQuery,
    response: { status: 200, description: 'Users', schema: page(AdminUser) },
    handler: async ({ auth, query, res }) => {
      res.set('Cache-Control', 'no-store');
      return listAdminUsers(getDb(), auth!.user.id, query);
    },
  });
  api.route({
    method: 'get', path: '/users/:id', operationId: 'getUser', summary: 'Get a customer',
    tags, auth: 'admin', params: IdParams, response: { status: 200, description: 'User', schema: AdminUser }, errors: ['NOT_FOUND'],
    handler: async ({ params, res }) => {
      res.set('Cache-Control', 'no-store');
      return getAdminUser(getDb(), params.id);
    },
  });
  api.route({
    method: 'post', path: '/users', operationId: 'addUser', summary: 'Create a customer profile and Google invitation',
    description: 'Always creates an unverified USER. By default queues an invitation requiring verified Google sign-in; sendInvitation=false creates the profile without inviting. A matching email alone never grants sign-in.',
    tags, auth: 'admin', idempotent: true, body: AddUserBody,
    response: { status: 201, description: 'Created; invitation queued when requested', schema: AdminUser },
    errors: ['DUPLICATE_USER_EMAIL', 'INVALID_STATE'],
    handler: async ({ auth, body, idempotencyKey, requestId }) =>
      addCustomer(getDb(), { id: auth!.user.id, requestId }, idempotencyKey!, body),
  });
  api.route({
    method: 'patch', path: '/users/:id', operationId: 'updateUser', summary: 'Update customer profile fields',
    tags, auth: 'admin', idempotent: true, params: IdParams, body: UpdateUserBody,
    response: { status: 200, description: 'Updated', schema: AdminUser }, errors: ['NOT_FOUND', 'FORBIDDEN'],
    handler: async ({ auth, params, body, idempotencyKey, requestId }) =>
      updateCustomer(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!, body),
  });
  api.route({
    method: 'post', path: '/users/:id/invite', operationId: 'inviteCustomer', summary: 'Queue a new customer invitation',
    description: 'Invalidates any earlier unclaimed invitation and queues a replacement. Requires an active USER without Google sign-in. The token is kept out of API responses, audit and retry records.',
    tags, auth: 'admin', idempotent: true, params: IdParams,
    response: { status: 202, description: 'Invitation queued', schema: Accepted }, errors: ['NOT_FOUND', 'FORBIDDEN', 'INVALID_STATE'],
    handler: async ({ auth, params, idempotencyKey, requestId }) =>
      inviteCustomer(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!),
  });
  for (const action of ['suspend', 'reactivate', 'deactivate'] as const) {
    const operationId = action === 'suspend' ? 'suspendUser' : action === 'reactivate' ? 'reactivateUser' : 'deleteUser';
    api.route({
      method: 'post', path: `/users/:id/${action}`, operationId, summary: `${action} customer access`,
      description: action === 'reactivate' ? 'Restores access without restoring revoked login sessions or invitations. Requires a fresh Google sign-in.'
        : 'Revokes customer logins and unclaimed invitations. Usage deadlines continue; session termination is a separate action. Referenced history remains intact.',
      tags, auth: 'admin', idempotent: true, params: IdParams, body: StatusReason,
      response: { status: 200, description: 'Customer status saved', schema: AdminUser }, errors: ['NOT_FOUND', 'INVALID_STATE', 'FORBIDDEN'],
      handler: async ({ auth, params, body, idempotencyKey, requestId }) =>
        changeCustomerStatus(getDb(), { id: auth!.user.id, requestId }, params.id, idempotencyKey!, action, body.reason),
    });
  }
}
