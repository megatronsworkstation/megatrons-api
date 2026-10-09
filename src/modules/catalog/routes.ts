import { getDb } from '../../db/client.js';
import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
import { listPlans } from './list.js';
import { adminPlan, publicPlan } from './model.js';
import {
  AddPlanBody,
  AdminListPlansQuery,
  AdminPlan,
  ListPlansQuery,
  Plan,
  PlanType,
  UpdatePlanBody,
  UpdateTypeBody,
} from './schemas.js';
import { addPlan, getPlan, listTypes, setPlanStatus, updatePlan, updateType } from './service.js';

export function registerCatalogRoutes(api: ApiRouter) {
  api.route({
    method: 'get',
    path: '/plans',
    operationId: 'listPlans',
    summary: 'Active plans with prices, duration rules and perks',
    description: 'Public catalog; no sign-in needed. Filters and ordering must stay the same when following a cursor.',
    tags: ['Plans'],
    auth: 'public',
    query: ListPlansQuery,
    response: { status: 200, description: 'Active plans', schema: page(Plan) },
    handler: async ({ query }) => {
      const result = await listPlans(getDb(), query, 'public');
      return {
        items: result.items.map(({ plan, perks }) => publicPlan(plan, perks ?? '')),
        nextCursor: result.nextCursor,
      };
    },
  });
}

export function registerAdminCatalogRoutes(api: ApiRouter) {
  const tags = ['Admin · Plans & perks'];

  api.route({
    method: 'get',
    path: '/plans',
    operationId: 'adminListPlans',
    summary: 'List plans (active and/or archived)',
    auth: 'admin',
    tags,
    query: AdminListPlansQuery,
    response: { status: 200, description: 'Plans', schema: page(AdminPlan) },
    handler: async ({ query }) => {
      const result = await listPlans(getDb(), query, 'admin');
      return {
        items: result.items.map(({ plan, perks }) => adminPlan(plan, perks ?? '')),
        nextCursor: result.nextCursor,
      };
    },
  });

  api.route({
    method: 'get',
    path: '/plans/:id',
    operationId: 'adminGetPlan',
    summary: 'Get a plan, including an archived plan',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Plan', schema: AdminPlan },
    errors: ['NOT_FOUND'],
    handler: async ({ params }) => getPlan(getDb(), params.id),
  });

  api.route({
    method: 'post',
    path: '/plans',
    operationId: 'addPlan',
    summary: 'Create an active plan',
    description: 'Perks come from the selected plan type. The plan, audit entry and live-update event commit together.',
    tags,
    auth: 'admin',
    body: AddPlanBody,
    response: { status: 201, description: 'Created plan', schema: AdminPlan },
    errors: ['DUPLICATE_PLAN_TITLE'],
    handler: async ({ body, auth, requestId }) =>
      addPlan(getDb(), body, { adminId: auth!.user.id, requestId }),
  });

  api.route({
    method: 'patch',
    path: '/plans/:id',
    operationId: 'updatePlan',
    summary: 'Update a plan',
    description: 'Partial changes are merged with the locked current plan and validated. Existing purchase snapshots stay unchanged.',
    tags,
    auth: 'admin',
    params: IdParams,
    body: UpdatePlanBody,
    response: { status: 200, description: 'Updated plan', schema: AdminPlan },
    errors: ['NOT_FOUND', 'DUPLICATE_PLAN_TITLE'],
    handler: async ({ params, body, auth, requestId }) =>
      updatePlan(getDb(), params.id, body, { adminId: auth!.user.id, requestId }),
  });

  api.route({
    method: 'post',
    path: '/plans/:id/archive',
    operationId: 'archivePlan',
    summary: 'Archive a plan',
    description: 'Hides the plan from the public catalog. Repeated requests preserve the original archive timestamp.',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Archived plan', schema: AdminPlan },
    errors: ['NOT_FOUND'],
    handler: async ({ params, auth, requestId }) =>
      setPlanStatus(getDb(), params.id, 'ARCHIVED', { adminId: auth!.user.id, requestId }),
  });

  api.route({
    method: 'post',
    path: '/plans/:id/restore',
    operationId: 'restorePlan',
    summary: 'Restore an archived plan',
    description: 'Revalidates plan terms and active-title uniqueness. Repeating a successful restore has no additional effect.',
    tags,
    auth: 'admin',
    params: IdParams,
    response: { status: 200, description: 'Restored plan', schema: AdminPlan },
    errors: ['NOT_FOUND', 'DUPLICATE_PLAN_TITLE', 'VALIDATION_ERROR'],
    handler: async ({ params, auth, requestId }) =>
      setPlanStatus(getDb(), params.id, 'ACTIVE', { adminId: auth!.user.id, requestId }),
  });

  api.route({
    method: 'get',
    path: '/types',
    operationId: 'listTypes',
    summary: 'List the four plan types and their perks',
    tags,
    auth: 'admin',
    response: { status: 200, description: 'Complete plan-type configuration', schema: page(PlanType) },
    handler: async () => listTypes(getDb()),
  });

  api.route({
    method: 'patch',
    path: '/types/:id',
    operationId: 'updateType',
    summary: 'Update perks for a plan type',
    description: 'Replaces the comma-separated perks shown for all current plans of this type. Existing purchase snapshots stay unchanged.',
    tags,
    auth: 'admin',
    params: IdParams,
    body: UpdateTypeBody,
    response: { status: 200, description: 'Updated plan type', schema: PlanType },
    errors: ['NOT_FOUND'],
    handler: async ({ params, body, auth, requestId }) =>
      updateType(getDb(), params.id, body.perks, { adminId: auth!.user.id, requestId }),
  });
}
