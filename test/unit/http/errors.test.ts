import { describe, expect, it } from 'vitest';
import { AppError } from '../../../src/domain/errors.js';
import { toErrorCode } from '../../../src/http/errors.js';

function withProps(message: string, props: Record<string, unknown>): Error {
  return Object.assign(new Error(message), props);
}

describe('toErrorCode', () => {
  it('passes an AppError code through', () => {
    expect(toErrorCode(new AppError('quota_exceeded'))).toBe('quota_exceeded');
  });

  it('maps a client that disconnects mid-body to a 4xx, not a database outage (review F-2)', () => {
    // What Node + Fastify raise when the socket closes before the body is complete.
    const aborted = withProps('aborted', { code: 'ECONNRESET', statusCode: 400 });
    expect(toErrorCode(aborted)).toBe('invalid_body');
  });

  it('still maps a pg connection reset (no statusCode) to service_busy', () => {
    expect(toErrorCode(withProps('read ECONNRESET', { code: 'ECONNRESET' }))).toBe('service_busy');
    expect(toErrorCode(withProps('lock timeout', { code: '55P03' }))).toBe('service_busy');
    expect(toErrorCode(new Error('timeout exceeded when trying to connect'))).toBe('service_busy');
  });

  it('maps a schema validation error and other Fastify 4xx errors to invalid_body', () => {
    expect(toErrorCode(withProps('body/prompt must be string', { validation: [], statusCode: 400 }))).toBe(
      'invalid_body',
    );
    expect(toErrorCode(withProps('Object contains forbidden prototype property', { statusCode: 400 }))).toBe(
      'invalid_body',
    );
  });

  it('maps an unknown error to internal_error', () => {
    expect(toErrorCode(new Error('boom'))).toBe('internal_error');
    expect(toErrorCode(withProps('boom', { statusCode: 500 }))).toBe('internal_error');
  });
});
