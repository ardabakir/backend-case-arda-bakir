import type { FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { AppError } from '../domain/errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the requireUserId hook; '' on routes without it. */
    userId: string;
  }
}

/** onRequest runs before the body is parsed, so no user + a broken body gives 401, not 400. */
export function requireUserId(maxLength: number): onRequestAsyncHookHandler {
  return async function (request: FastifyRequest) {
    const header = request.headers['x-user-id'];
    if (typeof header !== 'string' || header.trim() === '') throw new AppError('unauthorized');
    // Node joins repeated headers into "a, b"; reject two identities instead.
    if (countRawHeader(request.raw.rawHeaders, 'x-user-id') > 1) throw new AppError('invalid_user_id');
    if (header.length > maxLength) throw new AppError('invalid_user_id');
    request.userId = header;
  };
}

/** rawHeaders is [name, value, name, value, ...]. */
function countRawHeader(rawHeaders: string[], lowerName: string): number {
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === lowerName) count++;
  }
  return count;
}
