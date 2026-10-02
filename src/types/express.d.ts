import type { AuthContext } from '../middleware/auth.js';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext | null;
    }
  }
}

export {};
