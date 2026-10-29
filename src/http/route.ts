import { scheduleNotifications } from '../modules/notifications/background.js';
import type { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import type {
  ZodOpenApiOperationObject,
  ZodOpenApiPathsObject,
  ZodOpenApiResponseObject,
} from 'zod-openapi';
import { type ErrorCode, AppError, ERROR_STATUS, notImplemented } from '../lib/errors.js';
import { type AuthContext, requireAuth } from '../middleware/auth.js';
import { ErrorBody } from './schemas.js';

/**
 * Single source of truth for an endpoint: the same definition registers the Express
 * handler, validates input/output with Zod, and produces the OpenAPI operation.
 */
export type AuthLevel = 'public' | 'user' | 'admin' | 'cron';
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

type ZObj = z.ZodObject<z.ZodRawShape>;
type Infer<T> = T extends z.ZodType ? z.output<T> : undefined;

export interface HandlerContext<P, Q, B> {
  params: P;
  query: Q;
  body: B;
  /** Present for user/admin routes. */
  auth: AuthContext | null;
  /** Value of the Idempotency-Key header for idempotent routes. */
  idempotencyKey: string | null;
  requestId: string;
  req: Request;
  res: Response;
}

export interface RouteDef<
  P extends ZObj | undefined,
  Q extends ZObj | undefined,
  B extends z.ZodType | undefined,
  R extends z.ZodType | undefined,
> {
  method: Method;
  /** Express-style path relative to the router mount, e.g. `/purchases/:id`. */
  path: string;
  /** Spec operation name (§8–9), used as the OpenAPI operationId. */
  operationId: string;
  summary: string;
  description?: string;
  tags: string[];
  auth: AuthLevel;
  /** Requires an `Idempotency-Key` header (§7). */
  idempotent?: boolean;
  params?: P;
  query?: Q;
  body?: B;
  /** Documents a multipart/form-data body. Docs only: the handler parses the form itself. */
  multipartBody?: z.ZodObject<z.ZodRawShape>;
  response: {
    status: number;
    description: string;
    schema?: R;
    headers?: Record<string, string>;
    /** Defaults to application/json. Non-JSON handlers write to `res` themselves. */
    contentType?: string;
  };
  /** Domain errors this endpoint can return (auth/validation errors are added automatically). */
  errors?: ErrorCode[];
  /** Omit while unbuilt: the endpoint is documented and validated, and returns 501. */
  handler?: (ctx: HandlerContext<Infer<P>, Infer<Q>, Infer<B>>) => Promise<Infer<R> | void>;
  /** Skip the docs (e.g. health checks). */
  hidden?: boolean;
}

export const IDEMPOTENCY_HEADER = 'idempotency-key';
const IdempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9_\-:.]{8,128}$/, '8–128 chars: letters, digits, _ - : .');

function toFieldErrors(error: z.ZodError, prefix?: string) {
  const out: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = [prefix, ...issue.path.map(String)].filter(Boolean).join('.') || '_';
    (out[key] ??= []).push(issue.message);
  }
  return out;
}

function parseOrThrow<T extends z.ZodType>(schema: T, value: unknown, prefix: string): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Some fields are invalid.',
      toFieldErrors(parsed.error, prefix),
    );
  }
  return parsed.data;
}

export interface RegisteredOperation {
  operationId: string;
  method: Method;
  path: string;
  hasHandler: boolean;
}

export class ApiRouter {
  readonly paths: ZodOpenApiPathsObject = {};
  /** Every registered route, including hidden ones (checked by scripts/check-handlers.ts). */
  readonly operations: RegisteredOperation[] = [];

  constructor(
    private readonly router: Router,
    /** Prefix used in docs, matching where the router is mounted (e.g. `/v1`). */
    private readonly docsPrefix: string,
  ) {}

  route<
    P extends ZObj | undefined = undefined,
    Q extends ZObj | undefined = undefined,
    B extends z.ZodType | undefined = undefined,
    R extends z.ZodType | undefined = undefined,
  >(def: RouteDef<P, Q, B, R>): void {
    const guards = def.auth === 'public' ? [] : [requireAuth(def.auth)];

    const handler = async (req: Request, res: Response, _next: NextFunction) => {
      const params = def.params ? parseOrThrow(def.params, req.params, 'params') : undefined;
      const query = def.query ? parseOrThrow(def.query, req.query, 'query') : undefined;
      const body = def.body ? parseOrThrow(def.body, req.body ?? {}, 'body') : undefined;

      let idempotencyKey: string | null = null;
      if (def.idempotent) {
        const raw = req.get(IDEMPOTENCY_HEADER);
        if (!raw) {
          throw new AppError('VALIDATION_ERROR', 'Idempotency-Key header is required.', {
            'headers.Idempotency-Key': ['Required'],
          });
        }
        idempotencyKey = parseOrThrow(IdempotencyKey, raw, 'headers.Idempotency-Key');
      }

      if (!def.handler) throw notImplemented(def.operationId);

      const result = await def.handler({
        params: params as Infer<P>,
        query: query as Infer<Q>,
        body: body as Infer<B>,
        auth: req.auth ?? null,
        idempotencyKey,
        requestId: String(req.id),
        req,
        res,
      });

      if (res.headersSent) return;
      if (def.response.schema && result !== undefined) {
        // Parsing strips unknown keys, so internal columns (hashes, ciphertexts) cannot leak.
        try {
          res.status(def.response.status).json(def.response.schema.parse(result));
          if (def.method !== 'get') scheduleNotifications();
        } catch (error) {
          console.error(`[Zod Response Error in ${def.operationId}]:`, error);
          throw error;
        }
      } else {
        res.status(def.response.status).end();
        if (def.method !== 'get') scheduleNotifications();
      }
    };

    this.router[def.method](def.path, ...guards, handler);
    this.operations.push({
      operationId: def.operationId,
      method: def.method,
      path: this.docsPrefix + def.path,
      hasHandler: !!def.handler,
    });
    if (!def.hidden) this.document(def);
  }

  private document(
    def: RouteDef<ZObj | undefined, ZObj | undefined, z.ZodType | undefined, z.ZodType | undefined>,
  ) {
    const openApiPath = this.docsPrefix + def.path.replace(/:([A-Za-z_]+)/g, '{$1}');

    const errorCodes = new Set<ErrorCode>(def.errors ?? []);
    if (def.params || def.query || def.body || def.multipartBody || def.idempotent)
      errorCodes.add('VALIDATION_ERROR');
    if (def.auth === 'user' || def.auth === 'admin') {
      errorCodes.add('UNAUTHENTICATED');
      errorCodes.add('ACCOUNT_INACTIVE');
    }
    if (def.auth === 'admin') errorCodes.add('FORBIDDEN');
    if (def.auth === 'cron') errorCodes.add('UNAUTHENTICATED');
    if (def.idempotent) errorCodes.add('IDEMPOTENCY_KEY_REUSED');
    if (!def.handler) errorCodes.add('NOT_IMPLEMENTED');

    const byStatus = new Map<number, ErrorCode[]>();
    for (const code of errorCodes) {
      const status = ERROR_STATUS[code];
      byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
    }

    const responses: Record<string, ZodOpenApiResponseObject> = {
      [String(def.response.status)]: {
        description: def.response.description,
        ...(def.response.schema
          ? {
              content: {
                [def.response.contentType ?? 'application/json']: { schema: def.response.schema },
              },
            }
          : {}),
        ...(def.response.headers
          ? {
              headers: z.object(
                Object.fromEntries(
                  Object.entries(def.response.headers).map(([h, d]) => [
                    h,
                    z.string().meta({ description: d }),
                  ]),
                ),
              ),
            }
          : {}),
      },
    };
    for (const [status, codes] of [...byStatus.entries()].sort(([a], [b]) => a - b)) {
      responses[String(status)] = {
        description: `Error codes: ${codes.join(', ')}`,
        content: { 'application/json': { schema: ErrorBody } },
      };
    }

    const security =
      def.auth === 'public'
        ? []
        : def.auth === 'cron'
          ? [{ cronSecret: [] }]
          : [{ sessionCookie: [] }];

    const operation: ZodOpenApiOperationObject = {
      operationId: def.operationId,
      summary: def.summary,
      description:
        [
          def.description,
          def.auth === 'admin' ? '**Admin only.**' : undefined,
          def.handler ? undefined : '_Status: not implemented yet (returns 501)._',
        ]
          .filter(Boolean)
          .join('\n\n') || undefined,
      tags: def.tags,
      security,
      requestParams: {
        ...(def.params ? { path: def.params } : {}),
        ...(def.query ? { query: def.query } : {}),
        ...(def.idempotent
          ? {
              header: z.object({
                [IDEMPOTENCY_HEADER]: IdempotencyKey.optional().meta({
                  description: 'Unique per logical write; retries reuse it (§7)',
                }),
              }),
            }
          : {}),
      },
      ...(def.body
        ? { requestBody: { required: true, content: { 'application/json': { schema: def.body } } } }
        : def.multipartBody
          ? {
              requestBody: {
                required: true,
                content: { 'multipart/form-data': { schema: def.multipartBody } },
              },
            }
          : {}),
      responses,
    };

    const item = (this.paths[openApiPath] ??= {});
    (item as Record<string, ZodOpenApiOperationObject>)[def.method] = operation;
  }
}
