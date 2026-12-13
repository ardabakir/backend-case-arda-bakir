import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { AppError, ERROR_STATUS, type ErrorCode } from '../../src/domain/errors.js';
import { FakeAiProvider } from '../../src/provider/fake.js';
import { FakeCache, FakeRepository } from '../helpers/fakes.js';

let app: FastifyInstance;
afterEach(async () => {
  await app?.close();
});

/** An app on in-memory fakes; tiny provider timings so a call takes milliseconds. */
function fakeApp(env: Record<string, string> = {}): FastifyInstance {
  app = buildApp({
    config: loadConfig(env),
    repo: new FakeRepository(),
    cache: new FakeCache(),
    provider: new FakeAiProvider({ delayMs: 1, slowMs: 1, hangMs: 1000 }),
  });
  return app;
}

/** An app with a small body limit and test routes for driving the error handler. */
function testApp(): FastifyInstance {
  fakeApp({ BODY_LIMIT_BYTES: '100' });
  app.post(
    '/echo',
    {
      schema: {
        body: {
          type: 'object',
          required: ['prompt'],
          properties: { prompt: { type: 'string' } },
        },
      },
    },
    async (req) => req.body,
  );
  app.get<{ Params: { code: ErrorCode } }>('/throw/:code', async (req) => {
    throw new AppError(req.params.code);
  });
  app.get('/throw-plain', async () => {
    throw new Error('boom');
  });
  app.get('/throw-pg-lock', async () => {
    throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
  });
  app.get<{ Querystring: { code?: string; message?: string } }>('/throw-db', async (req) => {
    throw Object.assign(new Error(req.query.message ?? 'db error'), req.query.code ? { code: req.query.code } : {});
  });
  return app;
}

describe('GET /health', () => {
  it('returns 200', async () => {
    const res = await testApp().inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });
});

describe('error handler', () => {
  it('returns 404 not_found for an unknown route', async () => {
    const res = await testApp().inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
  });

  it.each(Object.entries(ERROR_STATUS) as [ErrorCode, number][])(
    'maps AppError(%s) to %i',
    async (code, status) => {
      const res = await testApp().inject({ method: 'GET', url: `/throw/${code}` });
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ error: code });
    },
  );

  it('maps an unexpected error to 500 internal_error without leaking the message', async () => {
    const res = await testApp().inject({ method: 'GET', url: '/throw-plain' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'internal_error' });
  });

  it('maps Postgres lock timeout (55P03) to 503 service_busy', async () => {
    const res = await testApp().inject({ method: 'GET', url: '/throw-pg-lock' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'service_busy' });
  });

  // Database down, restarting or overloaded -> 503, not 500 (DECISIONS #34, review M0-1).
  it.each([
    ['pool slot timeout', { message: 'timeout exceeded when trying to connect' }],
    ['TCP connect timeout', { message: 'Connection terminated due to connection timeout' }],
    ['query read timeout (Postgres hung)', { message: 'Query read timeout' }],
    ['connection refused', { code: 'ECONNREFUSED' }],
    ['connection reset', { code: 'ECONNRESET' }],
    ['DNS failure', { code: 'ENOTFOUND' }],
    ['SQLSTATE 08006 connection failure', { code: '08006' }],
    ['SQLSTATE 57P01 admin shutdown', { code: '57P01' }],
    ['SQLSTATE 57P03 cannot connect now', { code: '57P03' }],
  ])('maps %s to 503 service_busy', async (_name, query) => {
    const res = await testApp().inject({ method: 'GET', url: '/throw-db', query });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'service_busy' });
  });

  it.each([
    ['a constraint violation (23505)', { code: '23505' }],
    ['a syntax error (42601)', { code: '42601' }],
  ])('keeps %s as 500 internal_error', async (_name, query) => {
    const res = await testApp().inject({ method: 'GET', url: '/throw-db', query });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'internal_error' });
  });

  it('answers a malformed URL with 404 not_found in the standard shape (review M0-3)', async () => {
    const res = await testApp().inject({ method: 'GET', url: '/%c0%zz' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
  });

  it('returns 413 payload_too_large over the body limit', async () => {
    const res = await testApp().inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ prompt: 'x'.repeat(200) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ error: 'payload_too_large' });
  });

  it('returns 415 unsupported_media_type for a non-JSON, non-text body', async () => {
    const res = await testApp().inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/xml' },
      payload: '<prompt>hi</prompt>',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json()).toEqual({ error: 'unsupported_media_type' });
  });

  it.each([
    ['broken JSON', 'application/json', '{"prompt":'],
    ['an empty JSON body', 'application/json', ''],
    ['__proto__', 'application/json', '{"prompt":"a","__proto__":{"x":1}}'],
    ['constructor.prototype', 'application/json', '{"prompt":"a","constructor":{"prototype":{"x":1}}}'],
    ['a number prompt (no type coercion)', 'application/json', '{"prompt":123}'],
    ['a missing prompt', 'application/json', '{}'],
    ['a text/plain body', 'text/plain', 'hello'],
  ])('returns 400 invalid_body for %s', async (_name, contentType, payload) => {
    const res = await testApp().inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': contentType },
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_body' });
  });

  it('accepts a valid body', async () => {
    const res = await testApp().inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"prompt":"hi"}',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ prompt: 'hi' });
  });
});

describe('POST /v1/generations (fakes)', () => {
  function post(headers: Record<string, string | string[]>, payload: string) {
    return fakeApp({ USER_ID_MAX_LENGTH: '10' }).inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { 'content-type': 'application/json', ...headers },
      payload,
    });
  }

  it('returns 201 with { id, prompt, result, cached, createdAt } and an ISO createdAt', async () => {
    const res = await post({ 'x-user-id': 'u1' }, '{"prompt":"  Merhaba  "}');
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['cached', 'createdAt', 'id', 'prompt', 'result']);
    expect(body).toMatchObject({ prompt: 'Merhaba', result: 'Sonuç: merhaba', cached: false });
    expect(new Date(body.createdAt).toISOString()).toBe(body.createdAt);
  });

  it.each([
    ['missing', {}],
    ['empty', { 'x-user-id': '' }],
    ['whitespace only', { 'x-user-id': '   ' }],
  ])('returns 401 unauthorized when X-User-Id is %s', async (_n, headers) => {
    const res = await post(headers, '{"prompt":"hi"}');
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });

  it('returns 400 invalid_user_id when X-User-Id is too long', async () => {
    const res = await post({ 'x-user-id': 'u'.repeat(11) }, '{"prompt":"hi"}');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_user_id' });
  });

  it.each([
    ['two different values', ['alice', 'bob']],
    ['the same value twice', ['alice', 'alice']],
    ['a value and an empty one', ['alice', '']],
  ])('returns 400 invalid_user_id when X-User-Id is sent twice: %s (S-4)', async (_n, values) => {
    const res = await post({ 'x-user-id': values }, '{"prompt":"hi"}');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_user_id' });
  });

  it('accepts an X-User-Id of exactly the maximum length', async () => {
    const res = await post({ 'x-user-id': 'u'.repeat(10) }, '{"prompt":"hi"}');
    expect(res.statusCode).toBe(201);
  });

  it('checks the user before the body: no user + broken body -> 401 (R2-L2)', async () => {
    const res = await post({}, '{"prompt":');
    expect(res.statusCode).toBe(401);
  });

  it('returns 400 invalid_prompt for a blank prompt', async () => {
    const res = await post({ 'x-user-id': 'u1' }, '{"prompt":"   "}');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_prompt' });
  });

  it('limits the time to receive a whole request to 30 s (S-3)', async () => {
    // Fastify passes requestTimeout to Node's server, which closes a connection
    // whose request (headers + body) isn't complete in time.
    const server = fakeApp().server;
    expect(server.requestTimeout).toBe(30_000);
    // Node only enforces it on time if headersTimeout isn't longer (measured).
    expect(server.headersTimeout).toBe(30_000);
  });

  it('leaves /health open (no X-User-Id needed)', async () => {
    const res = await fakeApp().inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });
});
