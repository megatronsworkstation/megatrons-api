import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';

export function validatedReturnPath(path = '/'): string {
  if (!config.auth.allowedReturnPaths.includes(path) || path.startsWith('//') || path.includes('\\')) {
    throw new AppError('VALIDATION_ERROR', 'Invalid return path.', { returnPath: ['Use a configured return path.'] });
  }
  return path;
}
