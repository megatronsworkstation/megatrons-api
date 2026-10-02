import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
import {
  AddPerkBody,
  AddPlanBody,
  AdminListPlansQuery,
  AdminPlan,
  ListPerksQuery,
  ListPlansQuery,
  Perk,
  Plan,
  UpdatePerkBody,
  UpdatePlanBody,
} from './schemas.js';

export function registerCatalogRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/plans',
    operationId: 'listPlans',
    summary: 'Active plans with prices, duration rules and perks',
    description: 'Public catalog; no sign-in needed.',
    tags: ['Plans'],
    auth: 'public',
    query: ListPlansQuery,
    response: { status: 200, description: 'Active plans', schema: page(Plan) },
  });
}

export function registerAdminCatalogRoutes(api: ApiRouter) {
  const tags = ['Admin · Plans & perks'];

  api.route({
    method: 'get',
    path: '/plans',
    operationId: 'adminListPlans',
    summary: 'List plans (active and/or archived)',
    tags,
    auth: 'admin',
    query: AdminListPlansQuery,
    response: { status: 200, description: 'Plans', schema: page(AdminPlan) },
  });

  api.route({
    method: 'get',
    path: '/plans/:id',
    operationId: 'adminGetPlan',
    summary: 'Get a plan',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Plan', schema: AdminPlan },
    errors: ['NOT_FOUND'],
  });

  api.route({
    method: 'post',
    path: '/plans',
    operationId: 'addPlan',
    summary: 'Create a plan (optionally with new perks)',
    description:
      'Title uniqueness is checked case- and whitespace-insensitively among active plans. All-or-nothing: a failure leaves no plan or perk records.',
    tags,
    auth: 'admin',
    body: AddPlanBody,
    response: { status: 201, description: 'Created', schema: AdminPlan },
    errors: ['DUPLICATE_PLAN_TITLE', 'PERK_CONFLICT', 'NOT_FOUND'],
  });

  api.route({
    method: 'patch',
    path: '/plans/:id',
    operationId: 'updatePlan',
    summary: 'Update a plan',
    description: 'Existing purchases keep their saved terms (§3.1).',
    tags,
    auth: 'admin',
    params: IdParams,
    body: UpdatePlanBody,
    response: { status: 200, description: 'Updated', schema: AdminPlan },
    errors: ['NOT_FOUND', 'DUPLICATE_PLAN_TITLE', 'PERK_CONFLICT'],
  });

  api.route({
    method: 'post',
    path: '/plans/:id/archive',
    operationId: 'archivePlan',
    summary: 'Archive a plan (stops new purchases)',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Archived', schema: AdminPlan },
    errors: ['NOT_FOUND', 'INVALID_STATE'],
  });

  api.route({
    method: 'post',
    path: '/plans/:id/restore',
    operationId: 'restorePlan',
    summary: 'Restore an archived plan',
    description: 'Re-runs current validation and title checks.',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Restored', schema: AdminPlan },
    errors: ['NOT_FOUND', 'INVALID_STATE', 'DUPLICATE_PLAN_TITLE'],
  });

  api.route({
    method: 'get',
    path: '/perks',
    operationId: 'listPerks',
    summary: 'List perks',
    tags,
    auth: 'admin',
    query: ListPerksQuery,
    response: { status: 200, description: 'Perks', schema: page(Perk) },
  });

  api.route({
    method: 'post',
    path: '/perks',
    operationId: 'addPerk',
    summary: 'Create a perk',
    tags,
    auth: 'admin',
    body: AddPerkBody,
    response: { status: 201, description: 'Created', schema: Perk },
    errors: ['PERK_CONFLICT'],
  });

  api.route({
    method: 'patch',
    path: '/perks/:id',
    operationId: 'updatePerk',
    summary: "Edit a perk's label (key is immutable)",
    tags,
    auth: 'admin',
    params: IdParams,
    body: UpdatePerkBody,
    response: { status: 200, description: 'Updated', schema: Perk },
    errors: ['NOT_FOUND', 'PERK_CONFLICT'],
  });

  api.route({
    method: 'delete',
    path: '/perks/:id',
    operationId: 'removePerk',
    summary: 'Archive a perk',
    description:
      'Fails with PERK_IN_USE while any plan still uses it. Purchase snapshots keep their saved labels.',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Archived', schema: Perk },
    errors: ['NOT_FOUND', 'PERK_IN_USE'],
  });
}
