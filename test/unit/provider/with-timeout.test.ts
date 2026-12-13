import { describe, expect, it } from 'vitest';
import { FakeAiProvider, FakeProviderError } from '../../../src/provider/fake.js';
import type { AiProvider } from '../../../src/provider/types.js';
import { ProviderTimeoutError, withTimeout } from '../../../src/provider/with-timeout.js';
import { ControllableProvider } from '../../helpers/controllable-provider.js';

const fake = new FakeAiProvider({ delayMs: 5, slowMs: 60, hangMs: 5000 });
const TIMEOUT_MS = 20;

describe('withTimeout', () => {
  it('passes a result through', async () => {
    await expect(withTimeout(fake, TIMEOUT_MS).generate('merhaba')).resolves.toBe('Sonuç: merhaba');
  });

  it('passes a provider error through unchanged (502, not 504)', async () => {
    const err = await withTimeout(fake, TIMEOUT_MS).generate('error x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FakeProviderError);
  });

  it('times out a slow call with ProviderTimeoutError and aborts the provider', async () => {
    const inner = new ControllableProvider();
    const start = performance.now();
    const err = await withTimeout(inner, TIMEOUT_MS)
      .generate('timeout deneme')
      .catch((e: unknown) => e);
    const ms = performance.now() - start;

    expect(err).toBeInstanceOf(ProviderTimeoutError);
    expect((err as ProviderTimeoutError).timeoutMs).toBe(TIMEOUT_MS);
    expect(ms).toBeGreaterThanOrEqual(TIMEOUT_MS - 2);
    expect(ms).toBeLessThan(TIMEOUT_MS + 150);
    // The provider was told to stop.
    expect(inner.calls[0]?.signal?.aborted).toBe(true);
  });

  it('times out the real fake provider ("timeout…" hangs)', async () => {
    const err = await withTimeout(fake, TIMEOUT_MS).generate('timeout deneme').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderTimeoutError);
  });

  it('still times out on schedule when the provider ignores the signal', async () => {
    let lateResolve!: (v: string) => void;
    const ignoresSignal: AiProvider = {
      generate: () => new Promise<string>((resolve) => (lateResolve = resolve)),
    };
    const start = performance.now();
    const err = await withTimeout(ignoresSignal, TIMEOUT_MS)
      .generate('x')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderTimeoutError);
    expect(performance.now() - start).toBeLessThan(TIMEOUT_MS + 150);
    lateResolve('too late'); // dropped; must not throw or leak an unhandled rejection
  });

  it('reports the caller aborting as the caller\'s reason, not as a timeout', async () => {
    const ac = new AbortController();
    const call = withTimeout(fake, 1000).generate('slow x', ac.signal);
    setTimeout(() => ac.abort(new Error('client went away')), 5);
    const err = await call.catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ProviderTimeoutError);
    expect((err as Error).message).toBe('client went away');
  });

  it('does not start the call when the caller\'s signal is already aborted', async () => {
    const inner = new ControllableProvider();
    const err = await withTimeout(inner, TIMEOUT_MS)
      .generate('x', AbortSignal.abort(new Error('gone')))
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe('gone');
    expect(inner.callCount).toBe(0);
  });

  it('a result released while the call is pending wins', async () => {
    const inner = new ControllableProvider();
    const call = withTimeout(inner, 50).generate('x');
    await inner.waitForCalls(1);
    inner.resolveAll();
    await expect(call).resolves.toBe('Sonuç: x');
  });

  // The deadline edge (DR1-M7, M2-2). Both tests depend on event order, not on
  // wall-clock bounds, so they hold on a busy machine.

  it('reports a timeout (504) even when the provider reacts to the abort with its own error', async () => {
    // Like a real HTTP client: on abort it throws a plain error, not an AbortError.
    // The classification must come from which signal fired, not from the error type.
    let sawAbort = false;
    const socketClient: AiProvider = {
      generate: (_prompt, signal) =>
        new Promise<string>((_, reject) => {
          signal?.addEventListener('abort', () => {
            sawAbort = true;
            reject(new Error('socket closed'));
          });
        }),
    };
    const err = await withTimeout(socketClient, TIMEOUT_MS)
      .generate('x')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderTimeoutError);
    expect(sawAbort).toBe(true);
    // The cause is whichever rejection won: the provider's error or our TimeoutError.
    const cause = (err as ProviderTimeoutError).cause as Error;
    expect(cause.message === 'socket closed' || cause.name === 'TimeoutError').toBe(true);
  });

  it('keeps a provider error that happens before the deadline a provider error (502)', async () => {
    // The error comes from a timer that expires before the deadline timer. If the
    // loop is late, both are due in the same turn, but Node runs due timers in
    // expiry order and drains microtasks between them, so withTimeout classifies
    // the error before the deadline fires.
    const inner = new ControllableProvider();
    const call = withTimeout(inner, 50).generate('x');
    await inner.waitForCalls(1);
    setTimeout(() => inner.calls[0]!.reject(new Error('upstream 500')), 30);
    const err = await call.catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ProviderTimeoutError);
    expect((err as Error).message).toBe('upstream 500');
  });
});

describe('ControllableProvider', () => {
  it('waitForCalls resolves once n calls are in flight, then the test releases them', async () => {
    const p = new ControllableProvider();
    const results = Promise.all([1, 2, 3].map((i) => p.generate(`p${i}`)));
    await p.waitForCalls(3);
    expect(p.calls.map((c) => c.prompt)).toEqual(['p1', 'p2', 'p3']);
    p.resolveAll();
    await expect(results).resolves.toEqual(['Sonuç: p1', 'Sonuç: p2', 'Sonuç: p3']);
  });

  it('waitForCalls waits for calls made later', async () => {
    const p = new ControllableProvider({ autoResolve: true });
    const waiting = p.waitForCalls(2);
    await p.generate('a');
    await p.generate('b');
    await expect(waiting).resolves.toBeUndefined();
    expect(p.callCount).toBe(2);
  });

  it('rejects an already-aborted call without recording it or touching earlier calls', async () => {
    const p = new ControllableProvider({ autoResolve: true });
    await p.generate('first');
    await expect(p.generate('second', AbortSignal.abort(new Error('gone')))).rejects.toThrow('gone');
    expect(p.calls.map((c) => c.prompt)).toEqual(['first']);
  });

  it('rejects a pending call when its signal aborts', async () => {
    const p = new ControllableProvider();
    const ac = new AbortController();
    const call = p.generate('a', ac.signal);
    ac.abort(new Error('stop'));
    await expect(call).rejects.toThrow('stop');
  });

  it('lets the test reject a single call', async () => {
    const p = new ControllableProvider();
    const call = p.generate('a');
    await p.waitForCalls(1);
    p.calls[0]!.reject(new Error('boom'));
    await expect(call).rejects.toThrow('boom');
  });
});
