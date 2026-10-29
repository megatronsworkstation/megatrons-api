import { apiReference } from '@scalar/express-api-reference';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { API_PREFIX, buildApi } from './http/api.js';
import { logger } from './lib/logger.js';
import { loadAuth } from './middleware/auth.js';
import { originCheck } from './middleware/csrf.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestId } from './middleware/request-id.js';
import { ensureRuntimeConfig } from './config/index.js';
import { handleNombaWebhook } from './modules/webhooks/nomba.js';

export function createApp() {
  const app = express();
  const { router, document } = buildApi();

  app.disable('x-powered-by');
  app.set('trust proxy', true); // Vercel sets X-Forwarded-For
  app.set('query parser', 'extended');

  app.use((_req, _res, next) => {
    void ensureRuntimeConfig().finally(() => next());
  });

  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).id,
      autoLogging: env.NODE_ENV !== 'test',
      serializers: {
        req: (req: { id: string; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url,
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );

  // Docs need inline scripts; keep the strict CSP for the API itself.
  app.get('/openapi.json', (_req, res) => {
    res.json(document);
  });
  app.use('/docs', apiReference({ url: '/openapi.json', pageTitle: 'Megatron API' }));

  app.use(helmet());
  app.use(
    cors({
      origin: env.WEB_ORIGINS,
      credentials: true,
      exposedHeaders: ['x-request-id'],
      allowedHeaders: ['content-type', 'idempotency-key', 'x-request-id'],
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  // Apple Sign In posts the callback as a form from appleid.apple.com.
  app.use(
    `${API_PREFIX}/auth/oauth/apple/callback`,
    express.urlencoded({ extended: false, limit: '20kb' }),
  );
  app.use(cookieParser());

  // Nomba webhooks (health checks and transfer notifications)
  app.all('/webhooks/nomba', handleNombaWebhook);
  app.all('/api/webhooks/nomba', handleNombaWebhook);
  app.all(`${API_PREFIX}/webhooks/nomba`, handleNombaWebhook);

  app.use(API_PREFIX, (req, res, next) =>
    req.path === '/auth/oauth/apple/callback' ? next() : originCheck(req, res, next),
  );
  app.use(API_PREFIX, loadAuth, router);

  app.get('/', (_req, res) => {
    res.redirect('/docs');
  });

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
