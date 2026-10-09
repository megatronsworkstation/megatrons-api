import { apiReference } from '@scalar/express-api-reference';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { API_PREFIX, buildApi } from './http/api.js';
import { logger } from './lib/logger.js';
import { requestPathForLogs } from './lib/request-path.js';
import { loadAuth } from './middleware/auth.js';
import { csrfCheck, originCheck } from './middleware/csrf.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestId } from './middleware/request-id.js';
import { notificationBackground } from './modules/notifications/background.js';

export function createApp() {
  const app = express();
  const { router, document } = buildApi();

  app.disable('x-powered-by');
  app.set('trust proxy', true); // Vercel sets X-Forwarded-For
  app.set('query parser', 'extended');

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
          url: requestPathForLogs(req.url),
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
      allowedHeaders: ['content-type', 'idempotency-key', 'x-request-id', 'x-csrf-token'],
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use(API_PREFIX, originCheck);
  app.use(API_PREFIX, notificationBackground, loadAuth, csrfCheck, router);

  app.get('/', (_req, res) => {
    res.redirect('/docs');
  });

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
