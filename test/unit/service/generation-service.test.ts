// Every branch of the POST flow (PLAN.md sections 2 and 7) with in-memory fakes.
import { beforeEach, describe, expect, it } from 'vitest';
import { AppError, type ErrorCode } from '../../../src/domain/errors.js';
import { cacheKey } from '../../../src/domain/prompt.js';
import type { AiProvider } from '../../../src/provider/types.js';
import { ProviderTimeoutError } from '../../../src/provider/with-timeout.js';
import { GenerationService } from '../../../src/service/generation-service.js';
import { FakeCache, FakeRepository, RecordingLogger, type EventLog } from '../../helpers/fakes.js';

/** A provider that records its calls in the event log and answers via `answer`. */
class ScriptedProvider implements AiProvider {
  readonly prompts: string[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  answer: (prompt: string) => Promise<string> = async (p) => `Sonuç: ${p}`;
  constructor(private readonly events: EventLog) {}
  generate(prompt: string, signal?: AbortSignal): Promise<string> {
    this.events.push('provider.generate');
    this.prompts.push(prompt);
    this.signals.push(signal);
    return this.answer(prompt);
  }
}

let events: EventLog;
let repo: FakeRepository;
let cache: FakeCache;
let provider: ScriptedProvider;
let log: RecordingLogger;
let service: GenerationService;

beforeEach(() => {
  events = [];
  repo = new FakeRepository(events, 5);
  cache = new FakeCache(events);
  provider = new ScriptedProvider(events);
  log = new RecordingLogger();
  service = new GenerationService({
    repo,
    cache,
    provider,
    promptMaxChars: 2000,
    historyDefaultLimit: 20,
    historyMaxLimit: 100,
    log,
  });
});

async function expectAppError(p: Promise<unknown>, code: ErrorCode): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe(code);
}

describe('GenerationService.create', () => {
  it('cache miss: reserve, call the provider with the normalized prompt, finalize, cache, respond', async () => {
    const g = await service.create('u1', '  Merhaba   DÜNYA ');
    expect(g).toMatchObject({ prompt: 'Merhaba   DÜNYA', result: 'Sonuç: merhaba dünya', cached: false });
    expect(provider.prompts).toEqual(['merhaba dünya']);
    // The cache write is awaited after the DB write and before the response (DR1-H3).
    expect(events).toEqual([
      'cache.get',
      'repo.reserve',
      'provider.generate',
      'repo.finalize',
      'cache.set',
      'cache.set:done',
    ]);
    expect(cache.entries.get(cacheKey('merhaba dünya'))).toBe('Sonuç: merhaba dünya');
    expect(repo.rowsFor('u1')).toMatchObject([{ status: 'succeeded', cached: false }]);
  });

  it('does not respond until the cache write has finished (DR1-H3)', async () => {
    cache.holdSet = true;
    let settled = false;
    const pending = service.create('u1', 'held').finally(() => (settled = true));
    // Let everything up to the held cache.set run.
    while (!events.includes('cache.set')) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(events.at(-1)).toBe('cache.set');
    cache.releaseSet();
    await expect(pending).resolves.toMatchObject({ prompt: 'held', cached: false });
    expect(events.at(-1)).toBe('cache.set:done');
  });

  it('passes no signal of its own (withTimeout adds the per-call one)', async () => {
    await service.create('u1', 'x');
    expect(provider.signals).toEqual([undefined]);
  });

  it('cache hit: saves a cached history row, no reserve, no provider call', async () => {
    cache.entries.set(cacheKey('merhaba'), 'Sonuç: merhaba');
    const g = await service.create('u1', ' MERHABA ');
    expect(g).toMatchObject({ prompt: 'MERHABA', result: 'Sonuç: merhaba', cached: true });
    expect(events).toEqual(['cache.get', 'repo.insertCached']);
    expect(provider.prompts).toEqual([]);
    expect(repo.rowsFor('u1')).toMatchObject([{ cached: true, status: 'succeeded' }]);
  });

  it('cache hit works for a user with no quota left', async () => {
    for (let i = 0; i < 5; i++) await service.create('u1', `p${i}`);
    cache.entries.set(cacheKey('merhaba'), 'Sonuç: merhaba');
    await expect(service.create('u1', 'merhaba')).resolves.toMatchObject({ cached: true });
  });

  it('quota exceeded: 429 and the provider is never called', async () => {
    for (let i = 0; i < 5; i++) await service.create('u1', `p${i}`);
    events.length = 0;
    await expectAppError(service.create('u1', 'sixth'), 'quota_exceeded');
    expect(events).toEqual(['cache.get', 'repo.reserve']);
    expect(provider.prompts).toHaveLength(5);
  });

  it('provider error: releases the reservation, 502, nothing cached', async () => {
    provider.answer = async () => {
      throw new Error('boom');
    };
    await expectAppError(service.create('u1', 'error deneme'), 'provider_error');
    expect(events).toEqual(['cache.get', 'repo.reserve', 'provider.generate', 'repo.release']);
    expect(repo.rowsFor('u1')).toEqual([]);
    expect(cache.entries.size).toBe(0);
  });

  it('provider timeout: releases the reservation, 504, nothing cached', async () => {
    provider.answer = async () => {
      throw new ProviderTimeoutError(3000);
    };
    await expectAppError(service.create('u1', 'timeout deneme'), 'provider_timeout');
    expect(events).toEqual(['cache.get', 'repo.reserve', 'provider.generate', 'repo.release']);
    expect(repo.rowsFor('u1')).toEqual([]);
    expect(cache.entries.size).toBe(0);
  });

  it('a failed call does not use up the quota', async () => {
    provider.answer = async () => {
      throw new Error('boom');
    };
    for (let i = 0; i < 5; i++) await expectAppError(service.create('u1', `e${i}`), 'provider_error');
    provider.answer = async (p) => `Sonuç: ${p}`;
    await expect(service.create('u1', 'ok')).resolves.toMatchObject({ cached: false });
  });

  it.each([
    ['provider error', () => new Error('boom'), 'provider_error'],
    ['provider timeout', () => new ProviderTimeoutError(3000), 'provider_timeout'],
  ] as const)('%s with a failing release: still the same error, and it is logged', async (_n, makeErr, code) => {
    repo.failRelease = true;
    provider.answer = async () => {
      throw makeErr();
    };
    await expectAppError(service.create('u1', 'x'), code);
    expect(log.lines).toMatchObject([{ level: 'error' }]);
  });

  it('reservation expired: still caches the result, logs, 503 reservation_expired', async () => {
    repo.expireBeforeFinalize = true;
    await expectAppError(service.create('u1', 'slow one'), 'reservation_expired');
    expect(events).toEqual([
      'cache.get',
      'repo.reserve',
      'provider.generate',
      'repo.finalize',
      'cache.set',
      'cache.set:done',
    ]);
    expect(cache.entries.get(cacheKey('slow one'))).toBe('Sonuç: slow one');
    expect(log.lines).toMatchObject([{ level: 'warn' }]);
  });

  it('cache down: treated as a miss, the request still succeeds', async () => {
    cache.down = true;
    await expect(service.create('u1', 'merhaba')).resolves.toMatchObject({ cached: false });
    await expect(service.create('u1', 'MERHABA')).resolves.toMatchObject({ cached: false });
    expect(provider.prompts).toEqual(['merhaba', 'merhaba']);
  });

  it('database down during reserve: the error propagates and the provider is not called', async () => {
    repo.failReserve = true;
    await expect(service.create('u1', 'x')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(provider.prompts).toEqual([]);
  });

  it.each([
    ['empty', '   '],
    ['too long', 'a'.repeat(2001)],
    ['NUL', 'a\u0000'],
    ['a lone surrogate', 'a\ud800'],
  ])('invalid prompt (%s): 400, no cache, quota or provider', async (_n, prompt) => {
    await expectAppError(service.create('u1', prompt), 'invalid_prompt');
    expect(events).toEqual([]);
  });
});

describe('GenerationService.list', () => {
  const T = (ms: number) => new Date(Date.UTC(2026, 11, 13, 10, 0, 0, ms));

  /** Follows nextCursor to the end and returns every page. */
  async function allPages(userId: string, limit: string) {
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await service.list(userId, { limit, cursor });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return pages;
  }

  it('empty history: no items and no cursor', async () => {
    await expect(service.list('nobody', {})).resolves.toEqual({ items: [], nextCursor: null });
  });

  it('asks the repository for limit + 1 rows, with the default limit when none is given', async () => {
    await service.list('u1', {});
    await service.list('u1', { limit: '7' });
    expect(repo.listCalls.map((c) => c.limit)).toEqual([21, 8]);
    expect(repo.listCalls[0]!.cursor).toBeUndefined();
  });

  it('pages through tied timestamps: every row once, newest first, last page partial', async () => {
    // 7 rows; groups of 3 share a created_at.
    const added = [0, 0, 0, 1, 1, 1, 2].map((ms) => repo.addSucceeded('u1', T(ms)));
    const expected = [...added]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
      .map((g) => g.id);

    const pages = await allPages('u1', '2');
    expect(pages.map((p) => p.items.length)).toEqual([2, 2, 2, 1]);
    expect(pages.flatMap((p) => p.items.map((g) => g.id))).toEqual(expected);
    expect(pages.at(-1)!.nextCursor).toBeNull();
  });

  it('a page that exactly fills the limit with nothing after it has nextCursor null', async () => {
    repo.addSucceeded('u1', T(0));
    repo.addSucceeded('u1', T(1));
    const page = await service.list('u1', { limit: '2' });
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBeNull();
  });

  it('the cursor points at the last returned row', async () => {
    for (let i = 0; i < 3; i++) repo.addSucceeded('u1', T(i));
    const page = await service.list('u1', { limit: '2' });
    const last = page.items[1]!;
    const next = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString());
    expect(next).toEqual({ createdAt: last.createdAt.toISOString(), id: last.id });
  });

  it('returns only the requesting user and never pending rows', async () => {
    const mine = repo.addSucceeded('u1', T(0));
    repo.addSucceeded('u2', T(1));
    await repo.reserve({ userId: 'u1', prompt: 'p', promptNormalized: 'p' }); // pending
    const page = await service.list('u1', {});
    expect(page.items.map((g) => g.id)).toEqual([mine.id]);
  });

  it('items have the POST item shape', async () => {
    const g = await service.create('u1', 'Merhaba');
    const page = await service.list('u1', {});
    expect(page.items).toEqual([g]);
  });

  it.each([
    ['limit 0', { limit: '0' }, 'invalid_limit'],
    ['limit over the max', { limit: '101' }, 'invalid_limit'],
    ['limit repeated', { limit: ['1', '2'] }, 'invalid_limit'],
    ['bad cursor', { cursor: 'garbage' }, 'invalid_cursor'],
    ['empty cursor', { cursor: '' }, 'invalid_cursor'],
    ['cursor repeated', { cursor: ['a', 'b'] }, 'invalid_cursor'],
  ] as const)('%s: 400 before any repository call', async (_n, query, code) => {
    await expectAppError(service.list('u1', query), code);
    expect(repo.listCalls).toEqual([]);
  });
});
