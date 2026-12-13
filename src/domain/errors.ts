export const ERROR_STATUS = {
  invalid_user_id: 400,
  invalid_body: 400,
  invalid_prompt: 400,
  invalid_limit: 400,
  invalid_cursor: 400,
  unauthorized: 401,
  not_found: 404,
  payload_too_large: 413,
  unsupported_media_type: 415,
  quota_exceeded: 429,
  internal_error: 500,
  provider_error: 502,
  service_busy: 503,
  reservation_expired: 503,
  provider_timeout: 504,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class AppError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    options?: { cause?: unknown },
  ) {
    super(code, options);
    this.name = 'AppError';
    this.status = ERROR_STATUS[code];
  }
}
