import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { AppError, ERROR_STATUS, type ErrorCode } from '../domain/errors.js';

// Postgres: lock_timeout hit while waiting for the per-user advisory lock.
const PG_LOCK_NOT_AVAILABLE = '55P03';

// Socket errors when Postgres can't be reached (down, restarting, DNS).
const CONNECTION_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN']);

// pg timeouts (pool wait, TCP connect, query read). pg gives these no code, only a message.
const POOL_TIMEOUT_MESSAGE =
  /^(timeout exceeded when trying to connect|Connection terminated due to connection timeout|Query read timeout)$/;

/** DB unreachable or overloaded: temporary, so 503 rather than 500. */
function isDbUnavailable(code: unknown, message: unknown): boolean {
  if (typeof code === 'string') {
    if (code === PG_LOCK_NOT_AVAILABLE || CONNECTION_ERROR_CODES.has(code)) return true;
    // SQLSTATE 08xxx = connection exception; 57P01-57P03 = shutdown / "cannot connect now".
    if (/^08[0-9A-Z]{3}$/.test(code) || /^57P0[1-3]$/.test(code)) return true;
  }
  return typeof message === 'string' && POOL_TIMEOUT_MESSAGE.test(message);
}

export function toErrorCode(err: unknown): ErrorCode {
  if (err instanceof AppError) return err.code;

  const e = err as Partial<FastifyError> & { code?: unknown; message?: unknown };

  switch (e.code) {
    case 'FST_ERR_CTP_BODY_TOO_LARGE':
      return 'payload_too_large';
    case 'FST_ERR_CTP_INVALID_MEDIA_TYPE':
      return 'unsupported_media_type';
    case 'FST_ERR_CTP_EMPTY_JSON_BODY':
    case 'FST_ERR_CTP_INVALID_JSON_BODY':
    case 'FST_ERR_CTP_INVALID_CONTENT_LENGTH':
      return 'invalid_body';
    // A malformed URL or over-long path parameter can't name a route.
    case 'FST_ERR_BAD_URL':
    case 'FST_ERR_MAX_PARAM_LENGTH':
      return 'not_found';
  }

  // Query parameters have no schema, so a schema error here is always the body.
  if (Array.isArray(e.validation)) return 'invalid_body';

  // Before the DB check: a client abort mid-body has code ECONNRESET but statusCode 400,
  // and must not look like a DB outage. pg errors carry no statusCode.
  if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) return 'invalid_body';

  if (isDbUnavailable(e.code, e.message)) return 'service_busy';

  return 'internal_error';
}

export function errorHandler(err: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const code = toErrorCode(err);
  const status = ERROR_STATUS[code];
  if (status >= 500) {
    request.log.error({ err, code }, 'request failed');
  } else {
    request.log.info({ code, reason: (err as Error)?.message }, 'request rejected');
  }
  void reply.status(status).send({ error: code });
}

export function notFoundHandler(_request: FastifyRequest, reply: FastifyReply): void {
  void reply.status(404).send({ error: 'not_found' satisfies ErrorCode });
}
