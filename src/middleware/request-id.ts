import type { NextFunction, Request, Response } from 'express';
import { v7 as uuidv7 } from 'uuid';

const INBOUND = /^[A-Za-z0-9_\-:.]{8,128}$/;

export function requestId(req: Request, res: Response, next: NextFunction) {
  const inbound = req.get('x-request-id') ?? req.get('x-vercel-id');
  req.id = inbound && INBOUND.test(inbound) ? inbound : uuidv7();
  res.setHeader('x-request-id', req.id);
  next();
}
