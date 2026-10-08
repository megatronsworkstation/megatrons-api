import { eq } from 'drizzle-orm';
import type { ApiRouter } from '../../http/route.js';
import { IdParams, page } from '../../http/schemas.js';
import { getDb } from '../../db/client.js';
import { plans, planTypes } from '../../db/schema/catalog.js';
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
    handler: async () => {
      const db = getDb();
      
      const activePlans = await db.select().from(plans)
        .where(eq(plans.status, 'ACTIVE'))
        .orderBy(plans.priceKobo);

      const dbTypes = await db.select().from(planTypes);
      const typeMap = new Map(dbTypes.map(t => [t.name, t.perks]));

      return {
        items: activePlans.map((p) => ({
          id: p.id,
          title: p.title,
          type: p.tier as any,
          icon: p.icon as any,
          color: p.color,
          priceKobo: p.priceKobo,
          currency: p.currency as any,
          durationValue: p.durationValue,
          durationUnit: p.durationUnit as any,
          dayCountingMode: (p.dayCountingMode as any) ?? null,
          accessSummary: `${p.durationValue} ${p.durationUnit.toLowerCase()}`, 
          perks: typeMap.get(p.tier as any) || ''
        })),
        nextCursor: null
      };
    }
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
    handler: async ({ query }) => {
      const db = getDb();
      const { and, asc, desc, ilike } = await import('drizzle-orm');
      
      const conditions = [];
      if (query.status) conditions.push(eq(plans.status, query.status));
      if (query.search) conditions.push(ilike(plans.title, `%${query.search}%`));
      
      const orderByField = query.sort === 'priceKobo' ? plans.priceKobo : query.sort === 'title' ? plans.title : plans.createdAt;
      const orderFn = query.order === 'desc' ? desc : asc;

      const results = await db.select().from(plans)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(orderFn(orderByField));

      const dbTypes = await db.select().from(planTypes);
      const typeMap = new Map(dbTypes.map(t => [t.name, t.perks]));

      return {
        items: results.map((p) => ({
          id: p.id,
          title: p.title,
          type: p.tier as any,
          icon: p.icon as any,
          color: p.color,
          priceKobo: p.priceKobo,
          currency: p.currency as any,
          durationValue: p.durationValue,
          durationUnit: p.durationUnit as any,
          dayCountingMode: (p.dayCountingMode as any) ?? null,
          accessSummary: `${p.durationValue} ${p.durationUnit.toLowerCase()}`, 
          perks: typeMap.get(p.tier as any) || '',
          status: p.status as any,
          archivedAt: p.archivedAt ? p.archivedAt.toISOString() : null,
          createdAt: p.createdAt.toISOString(),
          updatedAt: p.updatedAt.toISOString()
        })),
        nextCursor: null
      };
    }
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
    summary: 'Create a plan',
    description: 'Title uniqueness is checked case- and whitespace-insensitively among active plans.',
    tags,
    auth: 'admin',
    body: AddPlanBody,
    response: { status: 201, description: 'Created', schema: AdminPlan },
    errors: ['DUPLICATE_PLAN_TITLE', 'NOT_FOUND'],
    handler: async ({ body }) => {
      const db = getDb();
      const { normalizeText } = await import('../../lib/normalize.js');
      const { sql } = await import('drizzle-orm');
      
      const normalizedTitle = normalizeText(body.title);

      let icon = 'clock';
      let color = '#10B981';

      if (body.type === 'BASIC') {
        icon = 'clock';
        color = '#10B981';
      } else if (body.type === 'VIP') {
        icon = 'star';
        color = '#F59E0B';
      } else if (body.type === 'CONFERENCE') {
        icon = 'users';
        color = '#3B82F6';
      } else if (body.type === 'ADDON') {
        icon = 'plus';
        color = '#6B7280';
      }

      const [plan] = await db.insert(plans).values({
        title: body.title,
        normalizedTitle,
        tier: body.type,
        icon,
        color,
        priceKobo: body.priceKobo,
        durationValue: body.durationValue,
        durationUnit: body.durationUnit,
        dayCountingMode: body.dayCountingMode || null,
      }).onConflictDoNothing({ target: plans.normalizedTitle, where: sql`status = 'ACTIVE'` }).returning();

      if (!plan) {
        const { AppError } = await import('../../lib/errors.js');
        throw new AppError('DUPLICATE_PLAN_TITLE', 'A plan with this title already exists.');
      }

      return {
        id: plan.id,
        title: plan.title,
        type: plan.tier as any,
        icon: plan.icon as any,
        color: plan.color,
        priceKobo: plan.priceKobo,
        currency: plan.currency as any,
        durationValue: plan.durationValue,
        durationUnit: plan.durationUnit as any,
        dayCountingMode: (plan.dayCountingMode as any) ?? null,
        accessSummary: `${plan.durationValue} ${plan.durationUnit.toLowerCase()}`, 
        perks: '',
        status: plan.status as any,
        archivedAt: plan.archivedAt ? plan.archivedAt.toISOString() : null,
        createdAt: plan.createdAt.toISOString(),
        updatedAt: plan.updatedAt.toISOString()
      } as any;
    }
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
    handler: async ({ params, body }) => {
      const db = getDb();
      const { normalizeText } = await import('../../lib/normalize.js');
      const { eq } = await import('drizzle-orm');
      
      const updateData: any = { ...body };
      if (body.title) {
        updateData.normalizedTitle = normalizeText(body.title);
      }
      if (updateData.dayCountingMode === undefined && 'dayCountingMode' in updateData) {
        updateData.dayCountingMode = null;
      }

      if (body.type) {
        updateData.tier = body.type;
        if (body.type === 'BASIC') {
          updateData.icon = 'clock';
          updateData.color = '#10B981';
        } else if (body.type === 'VIP') {
          updateData.icon = 'star';
          updateData.color = '#F59E0B';
        } else if (body.type === 'CONFERENCE') {
          updateData.icon = 'users';
          updateData.color = '#3B82F6';
        } else if (body.type === 'ADDON') {
          updateData.icon = 'plus';
          updateData.color = '#6B7280';
        }
      }

      let plan;
      if (Object.keys(updateData).length > 0) {
        try {
          const res = await db.update(plans).set(updateData).where(eq(plans.id, params.id)).returning();
          plan = res[0];
        } catch (e: any) {
          if (e.code === '23505') {
            const { AppError } = await import('../../lib/errors.js');
            throw new AppError('DUPLICATE_PLAN_TITLE', 'A plan with this title already exists.');
          }
          throw e;
        }
      } else {
        const res = await db.select().from(plans).where(eq(plans.id, params.id));
        plan = res[0];
      }

      if (!plan) {
        const { AppError } = await import('../../lib/errors.js');
        throw new AppError('NOT_FOUND', 'Plan not found');
      }

      return {
        id: plan.id,
        title: plan.title,
        type: plan.tier as any,
        icon: plan.icon as any,
        color: plan.color,
        priceKobo: plan.priceKobo,
        currency: plan.currency as any,
        durationValue: plan.durationValue,
        durationUnit: plan.durationUnit as any,
        dayCountingMode: (plan.dayCountingMode as any) ?? null,
        accessSummary: `${plan.durationValue} ${plan.durationUnit.toLowerCase()}`,
        perks: '',
        status: plan.status as any,
        archivedAt: plan.archivedAt ? plan.archivedAt.toISOString() : null,
        createdAt: plan.createdAt.toISOString(),
        updatedAt: plan.updatedAt.toISOString()
      } as any;
    }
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
    handler: async ({ params }) => {
      const db = getDb();
      const { eq } = await import('drizzle-orm');
      const [updated] = await db.update(plans)
        .set({ status: 'ARCHIVED', archivedAt: new Date() })
        .where(eq(plans.id, params.id))
        .returning();
      if (!updated) throw new Error('NOT_FOUND');
      return { 
        ...updated, 
        accessSummary: `${updated.durationValue} ${updated.durationUnit.toLowerCase()}`,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
        archivedAt: updated.archivedAt ? updated.archivedAt.toISOString() : null,
        perks: '' 
      } as any;
    }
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
    handler: async ({ params }) => {
      const db = getDb();
      const { eq } = await import('drizzle-orm');
      const [updated] = await db.update(plans)
        .set({ status: 'ACTIVE', archivedAt: null })
        .where(eq(plans.id, params.id))
        .returning();
      if (!updated) throw new Error('NOT_FOUND');
      return { 
        ...updated, 
        accessSummary: `${updated.durationValue} ${updated.durationUnit.toLowerCase()}`,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
        archivedAt: updated.archivedAt ? updated.archivedAt.toISOString() : null,
        perks: '' 
      } as any;
    }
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
      const { asc } = await import('drizzle-orm');
      
      const results = await db.select().from(planTypes).orderBy(asc(planTypes.name));

      return {
        items: results.map(t => ({
          id: t.id,
          name: t.name as any,
          perks: t.perks,
          createdAt: t.createdAt.toISOString(),
          updatedAt: t.updatedAt.toISOString(),
        })),
        nextCursor: null
      };
    }
  });

  api.route({
    method: 'patch',
    path: '/types/:id',
    operationId: 'updateType',
    summary: "Edit a plan type's perks",
    tags,
    auth: 'admin',
    params: IdParams,
    body: UpdateTypeBody,
    response: { status: 200, description: 'Updated', schema: PlanType },
    errors: ['NOT_FOUND'],
    handler: async ({ params, body }) => {
      const db = getDb();
      const { eq } = await import('drizzle-orm');

      const [typeObj] = await db.update(planTypes).set({ perks: body.perks }).where(eq(planTypes.id, params.id)).returning();
      
      if (!typeObj) {
        const { AppError } = await import('../../lib/errors.js');
        throw new AppError('NOT_FOUND', 'Type not found');
      }

      return {
        id: typeObj.id,
        name: typeObj.name as any,
        perks: typeObj.perks,
        createdAt: typeObj.createdAt.toISOString(),
        updatedAt: typeObj.updatedAt.toISOString(),
      } as any;
    }
  });
}
