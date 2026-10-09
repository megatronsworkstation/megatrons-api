import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { requestPathForLogs } from '../lib/request-path.js';

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction) {
  next(new AppError('NOT_FOUND', 'Route not found.'));
}

/** §13 — consistent error body. Unknown errors never leak internals. */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  let appError: AppError;
  if (err instanceof AppError) {
    appError = err;
  } else if (isBodyParserError(err)) {
    appError =
      err.type === 'entity.too.large'
        ? new AppError('PAYLOAD_TOO_LARGE', 'Request body is too large.')
        : new AppError('VALIDATION_ERROR', 'Malformed request body.');
  } else {
    logger.error({ err, requestId: req.id, path: requestPathForLogs(req.path) }, 'unhandled error');
    appError = new AppError('INTERNAL_ERROR', 'Something went wrong. Please try again.');
  }

  if (appError.status >= 500 && appError.code !== 'NOT_IMPLEMENTED') {
    logger.error({ code: appError.code, requestId: req.id }, appError.message);
  }

  if (res.headersSent) return;
  res.status(appError.status).json({
    code: appError.code,
    message: appError.message,
    ...(appError.fieldErrors ? { fieldErrors: appError.fieldErrors } : {}),
    ...(appError.details ? { details: appError.details } : {}),
    requestId: String(req.id),
  });
}

function isBodyParserError(err: unknown): err is { type: string; status: number } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    'status' in err &&
    typeof (err as { type: unknown }).type === 'string'
  );
}
