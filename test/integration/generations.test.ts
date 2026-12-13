// POST /v1/generations end to end against the real Postgres and Redis:
// the brief's required tests (a) and (b), the multi-instance test (PLAN.md
// section 11) and the input checks. Each test has its own user and prompts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeAiProvider } from '../../src/provider/fake.js';
import { ControllableProvider } from '../helpers/controllable-provider.js';
import { countRows, createTestApp, postGeneration, type TestApp } from '../helpers/test-app.js';

const newUser = () => `it-${randomUUID()}`;

/** A short pause, long enough for a 6th reservation to reach the provider if the lock were missing. */
const settle = () => new Promise((r) => setTimeout(r, 50));

function statusCounts(statuses: number[]): Record<number, number> {
  const counts: Record<number, number> = {};
  for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
  return counts;
}

describe('required test (a): 10 concurrent different prompts from one user', () => {
  const provider = new ControllableProvider();
  let t: TestApp;
  beforeAll(async () => {
    // Pool larger than the quota: all 10 requests can be inside reserve() at
    // once, so only the advisory lock (not a pool of 5) can hold them to 5.
    t = await createTestApp(provider, { DB_POOL_MAX: '10' });
  });
  afterAll(() => t.close());

  it('gives exactly 5 x 201 and 5 x 429, and 5 rows for that user', async () => {
    const user = newUser();
    const id = randomUUID();
    const requests = Array.from({ length: 10 }, (_, i) => postGeneration(t.app, user, { prompt: `prompt ${i} ${id}` }));

    // 5 calls in flight means 5 slots are reserved. Hold them a moment: no 6th
    // call may start while they're in flight.
    await provider.waitForCalls(5);
    await settle();
    expect({ inFlight: provider.callCount }).toEqual({ inFlight: 5 });
    // Resolve these and any late call, so a regression fails here, not by hanging.
    provider.releaseAll();
    const responses = await Promise.all(requests);

    expect(statusCounts(responses.map((r) => r.statusCode))).toEqual({ 201: 5, 429: 5 });
    for (const r of responses.filter((r) => r.statusCode === 429)) {
      expect(r.json()).toEqual({ error: 'quota_exceeded' });
    }
    for (const r of responses.filter((r) => r.statusCode === 201)) {
      expect(r.json()).toMatchObject({ cached: false });
    }
    // The provider was never called for the rejected requests.
    expect(provider.callCount).toBe(5);
    expect(await countRows(t.pool, user)).toEqual({ total: 5, quota: 5 });
  });
});

describe('required test (b): merhaba then MERHABA', () => {
  const provider = new ControllableProvider({ autoResolve: true });
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp(provider);
  });
  afterAll(() => t.close());

  it('serves the second from the cache: cached:true, provider called once, quota unchanged', async () => {
    const user = newUser();
    const id = randomUUID();

    const first = await postGeneration(t.app, user, { prompt: `merhaba-${id}` });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ prompt: `merhaba-${id}`, cached: false, result: `Sonuç: merhaba-${id}` });
    const quotaBefore = (await countRows(t.pool, user)).quota;

    const second = await postGeneration(t.app, user, { prompt: `MERHABA-${id.toUpperCase()}` });
    expect(second.statusCode).toBe(201);
    expect(second.json()).toMatchObject({
      prompt: `MERHABA-${id.toUpperCase()}`,
      cached: true,
      result: `Sonuç: merhaba-${id}`,
    });

    expect(provider.callCount).toBe(1);
    // Saved to history, but the quota (non-cached rows) is unchanged.
    expect(await countRows(t.pool, user)).toEqual({ total: 2, quota: quotaBefore });
  });

  it('serves a cached prompt to a user who has no quota left', async () => {
    const user = newUser();
    const id = randomUUID();
    for (let i = 0; i < 5; i++) {
      expect((await postGeneration(t.app, user, { prompt: `q${i} ${id}` })).statusCode).toBe(201);
    }
    expect((await postGeneration(t.app, user, { prompt: `q5 ${id}` })).statusCode).toBe(429);
    const cachedRes = await postGeneration(t.app, user, { prompt: `  Q0   ${id} ` });
    expect(cachedRes.statusCode).toBe(201);
    expect(cachedRes.json()).toMatchObject({ cached: true });
    expect(await countRows(t.pool, user)).toEqual({ total: 6, quota: 5 });
  });
});

describe('multi-instance (PLAN.md section 11)', () => {
  const provider = new ControllableProvider();
  let a: TestApp;
  let b: TestApp;
  beforeAll(async () => {
    // Two apps, each with its own pool and Redis client, on the same database.
    // 5 + 5 connections: all 10 requests can reserve at once, so only the lock limits them.
    [a, b] = await Promise.all([createTestApp(provider), createTestApp(provider)]);
  });
  afterAll(async () => {
    await Promise.all([a.close(), b.close()]);
  });

  it('10 concurrent requests split over two instances: 5 x 201, 5 x 429', async () => {
    const user = newUser();
    const id = randomUUID();
    const requests = Array.from({ length: 10 }, (_, i) =>
      postGeneration(i % 2 === 0 ? a.app : b.app, user, { prompt: `multi ${i} ${id}` }),
    );
    await provider.waitForCalls(5);
    await settle();
    expect({ inFlight: provider.callCount }).toEqual({ inFlight: 5 });
    provider.releaseAll();
    const responses = await Promise.all(requests);

    expect(statusCounts(responses.map((r) => r.statusCode))).toEqual({ 201: 5, 429: 5 });
    expect(provider.callCount).toBe(5);
    expect(await countRows(a.pool, user)).toEqual({ total: 5, quota: 5 });
  });
});

describe('provider failures (fake provider, short timeout)', () => {
  let t: TestApp;
  beforeAll(async () => {
    // Tiny timings: "error…" fails after 5 ms, "timeout…" hangs past the 100 ms deadline.
    t = await createTestApp(new FakeAiProvider({ delayMs: 5, slowMs: 5, hangMs: 10_000 }), {
      PROVIDER_TIMEOUT_MS: '100',
    });
  });
  afterAll(() => t.close());

  it('error -> 502 provider_error, quota unchanged, nothing cached', async () => {
    const user = newUser();
    const prompt = `error deneme ${randomUUID()}`;
    const res = await postGeneration(t.app, user, { prompt });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'provider_error' });
    expect(await countRows(t.pool, user)).toEqual({ total: 0, quota: 0 });
    // Not cached: the same prompt fails again rather than being served as a hit.
    expect((await postGeneration(t.app, user, { prompt })).statusCode).toBe(502);
  });

  it('timeout -> 504 provider_timeout after the deadline, quota unchanged', async () => {
    const user = newUser();
    const started = performance.now();
    const res = await postGeneration(t.app, user, { prompt: `TIMEOUT deneme ${randomUUID()}` });
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: 'provider_timeout' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(95);
    expect(await countRows(t.pool, user)).toEqual({ total: 0, quota: 0 });
  });
});

describe('input checks', () => {
  const provider = new ControllableProvider({ autoResolve: true });
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp(provider);
  });
  afterAll(() => t.close());

  it('{"prompt":123} -> 400 invalid_body, no row', async () => {
    const user = newUser();
    const res = await postGeneration(t.app, user, '{"prompt":123}');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_body' });
    expect(await countRows(t.pool, user)).toEqual({ total: 0, quota: 0 });
  });

  it('no X-User-Id and a broken body -> 401 unauthorized', async () => {
    const res = await postGeneration(t.app, undefined, '{"prompt":');
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });

  it('an empty prompt -> 400 invalid_prompt, provider not called, no row', async () => {
    const user = newUser();
    const before = provider.callCount;
    const res = await postGeneration(t.app, user, { prompt: ' \t ' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_prompt' });
    expect(provider.callCount).toBe(before);
    expect(await countRows(t.pool, user)).toEqual({ total: 0, quota: 0 });
  });
});
