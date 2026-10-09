import { Router } from 'express';
import { createDocument } from 'zod-openapi';
import { ApiRouter } from './route.js';
import { registerAdminConfigRoutes } from '../modules/admin/config.js';
import { registerAdminEventRoutes } from '../modules/admin/events.js';
import { registerAdminUserRoutes } from '../modules/admin/users.js';
import { registerAuthRoutes } from '../modules/auth/routes.js';
import { registerAdminCatalogRoutes, registerCatalogRoutes } from '../modules/catalog/routes.js';
import { registerMeRoutes } from '../modules/me/routes.js';
import {
  registerAdminPurchaseRoutes,
  registerPurchaseRoutes,
} from '../modules/purchases/routes.js';
import { registerAdminSessionRoutes, registerSessionRoutes } from '../modules/sessions/routes.js';
import { registerSystemRoutes } from '../modules/system/routes.js';
import { registerAdminVoucherRoutes, registerVoucherRoutes } from '../modules/vouchers/routes.js';

export const API_PREFIX = '/v1';

/** Builds the versioned routers and the OpenAPI document from the same definitions. */
export function buildApi() {
  const v1 = Router();
  const admin = Router();

  const api = new ApiRouter(v1, API_PREFIX);
  registerSystemRoutes(api);
  registerAuthRoutes(api);
  registerMeRoutes(api);
  registerCatalogRoutes(api);
  registerPurchaseRoutes(api);
  registerVoucherRoutes(api);
  registerSessionRoutes(api);

  const adminApi = new ApiRouter(admin, `${API_PREFIX}/admin`);
  registerAdminUserRoutes(adminApi);
  registerAdminCatalogRoutes(adminApi);
  registerAdminPurchaseRoutes(adminApi);
  registerAdminSessionRoutes(adminApi);
  registerAdminVoucherRoutes(adminApi);
  registerAdminConfigRoutes(adminApi);
  registerAdminEventRoutes(adminApi);

  v1.use('/admin', admin);

  const document = createDocument({
    openapi: '3.1.0',
    info: {
      title: 'Megatron API',
      version: '1.0.0',
      description: [
        'Plan purchase, voucher and check-in system (v1 specification, 1 Oct 2026).',
        '- **Auth:** Google sign-in with an HTTP-only session cookie. Cookie-authenticated writes require an allowed `Origin` and a session-bound `X-CSRF-Token` (GET `/v1/auth/csrf`).',
        '- **Times:** timestamps are UTC ISO 8601; business dates (`YYYY-MM-DD`) and date filters are WAT (UTC+1). Date ranges are inclusive.',
        '- **Money:** integer kobo, NGN.',
        '- **Lists:** `{ items, nextCursor }`; pass `cursor` to continue.',
        '- **Retries:** writes marked with `Idempotency-Key` replay the saved result when repeated with the same key and input.',
        '- **Errors:** `{ code, message, fieldErrors?, details?, requestId }`.',
      ].join('\n'),
    },
    servers: [{ url: '/', description: 'This server' }],
    tags: [
      { name: 'System' },
      { name: 'Auth' },
      { name: 'Profile' },
      { name: 'Plans' },
      { name: 'Purchases' },
      { name: 'Vouchers' },
      { name: 'Sessions' },
      { name: 'Admin · Customers' },
      { name: 'Admin · Plans & perks' },
      { name: 'Admin · Purchases' },
      { name: 'Admin · Check-in' },
      { name: 'Admin · Vouchers' },
      { name: 'Admin · Sessions' },
      { name: 'Admin · Config' },
      { name: 'Admin · Live updates' },
    ],
    components: {
      securitySchemes: {
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'mg_session',
          description: '`__Host-mg_session` in production',
        },
        cronSecret: { type: 'http', scheme: 'bearer', description: 'CRON_SECRET (Vercel Cron)' },
      },
    },
    paths: { ...api.paths, ...adminApi.paths },
  });

  return { router: v1, document };
}
