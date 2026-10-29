import { asc, eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { plans, planTypes } from '../../db/schema/catalog.js';
import { AppError } from '../../lib/errors.js';
import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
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
import { archivePlan, createPlan, listPlans, mapPlan, updatePlan } from './service.js';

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
    handler: async ({ query }) => listPlans(query),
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
    handler: async ({ query }) => listPlans(query, true),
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
    handler: async ({ params }) => {
      const [p] = await getDb().select().from(plans).where(eq(plans.id, params.id));
      if (!p) throw new AppError('NOT_FOUND', 'Plan not found.');
      return mapPlan(p);
    },
  });

  api.route({
    method: 'post',
    path: '/plans',
    operationId: 'addPlan',
    summary: 'Create a plan',
    description:
      'Title uniqueness is checked case- and whitespace-insensitively among active plans.',
    tags,
    auth: 'admin',
    body: AddPlanBody,
    response: { status: 201, description: 'Created', schema: AdminPlan },
    errors: ['DUPLICATE_PLAN_TITLE', 'NOT_FOUND'],
    handler: async ({ body }) => createPlan(body),
  });

  api.route({
    method: 'patch',
    path: '/plans/:id',
    operationId: 'updatePlan',
    summary: 'Update a plan',
    description: 'Existing purchases keep their saved terms (A 3.1).',
    tags,
    auth: 'admin',
    params: IdParams,
    body: UpdatePlanBody,
    response: { status: 200, description: 'Updated', schema: AdminPlan },
    errors: ['NOT_FOUND', 'DUPLICATE_PLAN_TITLE'],
    handler: async ({ params, body }) => updatePlan(params.id, body),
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
    handler: async ({ params }) => archivePlan(params.id, true),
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
    handler: async ({ params }) => archivePlan(params.id, false),
  });

  api.route({
    method: 'get',
    path: '/types',
    operationId: 'listTypes',
    summary: 'List plan types',
    tags,
    auth: 'admin',
    response: { status: 200, description: 'Plan types', schema: page(PlanType) },
    handler: async () => {
      const db = getDb();
      const results = await db.select().from(planTypes).orderBy(asc(planTypes.name));

      return {
        items: results.map((t) => ({
          id: t.id,
          name: t.name as any,
          perks: t.perks,
          icon: (t.icon ?? (t.name === 'VIP' ? 'crown' : t.name === 'CONFERENCE' ? 'presentation' : t.name === 'ADDON' ? 'laptop' : 'clock')) as any,
          createdAt: t.createdAt.toISOString(),
          updatedAt: t.updatedAt.toISOString(),
        })),
        nextCursor: null,
      };
    },
  });

  api.route({
    method: 'patch',
    path: '/types/:id',
    operationId: 'updateType',
    summary: "Edit a plan type's perks and icon",
    tags,
    auth: 'admin',
    params: IdParams,
    body: UpdateTypeBody,
    response: { status: 200, description: 'Updated', schema: PlanType },
    errors: ['NOT_FOUND'],
    handler: async ({ params, body }) => {
      const db = getDb();

      const [typeObj] = await db
        .update(planTypes)
        .set({
          ...(body.perks !== undefined ? { perks: body.perks } : {}),
          ...(body.icon ? { icon: body.icon } : {}),
          updatedAt: new Date(),
        })
        .where(eq(planTypes.id, params.id))
        .returning();

      if (!typeObj) {
        throw new AppError('NOT_FOUND', 'Type not found');
      }

      if (body.icon) {
        // Synchronize all plans under this type so all plans have the same icon
        await db
          .update(plans)
          .set({ icon: body.icon, updatedAt: new Date() })
          .where(eq(plans.tier, typeObj.name));
      }

      return {
        id: typeObj.id,
        name: typeObj.name as any,
        perks: typeObj.perks,
        icon: (typeObj.icon ?? 'clock') as any,
        createdAt: typeObj.createdAt.toISOString(),
        updatedAt: typeObj.updatedAt.toISOString(),
      } as any;
    },
  });
}
