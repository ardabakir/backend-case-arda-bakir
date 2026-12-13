import { describe, expect, it } from 'vitest';
import { FakeAiProvider, FakeProviderError } from '../../../src/provider/fake.js';

// Tiny real timings: Vitest's fake timers can't drive node:timers/promises or
// AbortSignal.timeout (R2-M5), and the brief forbids long real waits.
const provider = new FakeAiProvider({ delayMs: 10, slowMs: 40, hangMs: 5000 });

// For "this must take the normal path" checks: the other paths are so slow that a
// wrong path can't be confused with scheduling delay on a busy machine (M2-1).
const SLOW_PATHS_MS = 1000;
const normalOnly = new FakeAiProvider({ delayMs: 10, slowMs: SLOW_PATHS_MS, hangMs: SLOW_PATHS_MS });

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value?: T; error?: unknown }> {
  const start = performance.now();
  try {
    const value = await fn();
    return { ms: performance.now() - start, value };
  } catch (error) {
    return { ms: performance.now() - start, error };
  }
}

describe('FakeAiProvider', () => {
  it('returns "Sonuç: <prompt>" after delayMs', async () => {
    const r = await timed(() => normalOnly.generate('merhaba dünya'));
    expect(r.value).toBe('Sonuç: merhaba dünya');
    expect(r.ms).toBeGreaterThanOrEqual(9); // timers may fire up to ~1 ms early
    expect(r.ms).toBeLessThan(SLOW_PATHS_MS / 2); // not the slow or hang path
  });

  it('waits slowMs for "slow…" prompts, then succeeds', async () => {
    const r = await timed(() => provider.generate('slow one'));
    expect(r.value).toBe('Sonuç: slow one');
    expect(r.ms).toBeGreaterThanOrEqual(39);
  });

  it('throws after waiting for "error…" prompts', async () => {
    const r = await timed(() => provider.generate('error deneme'));
    expect(r.error).toBeInstanceOf(FakeProviderError);
    expect(r.ms).toBeGreaterThanOrEqual(9);
  });

  it('hangs for "timeout…" prompts until the signal aborts, then stops at once', async () => {
    const ac = new AbortController();
    const call = timed(() => provider.generate('timeout deneme', ac.signal));
    setTimeout(() => ac.abort(), 15);
    const r = await call;
    expect((r.error as Error).name).toBe('AbortError');
    expect(r.ms).toBeLessThan(200); // nowhere near hangMs (5 s)
  });

  it('rejects at once when given an already-aborted signal', async () => {
    const r = await timed(() => provider.generate('merhaba', AbortSignal.abort()));
    expect((r.error as Error).name).toBe('AbortError');
  });

  it('does not block the event loop while waiting', async () => {
    // A 5 ms timer must fire before a 40 ms provider call finishes. A provider that
    // busy-waited would finish first: its resolved promise settles before any timer.
    const order: string[] = [];
    const call = provider.generate('slow order test').then(() => order.push('provider'));
    setTimeout(() => order.push('timer'), 5);
    await call;
    expect(order).toEqual(['timer', 'provider']);
  });

  it('matches only a prefix: "slow" in the middle is a normal prompt', async () => {
    const r = await timed(() => normalOnly.generate('not slow'));
    expect(r.value).toBe('Sonuç: not slow');
    expect(r.ms).toBeLessThan(SLOW_PATHS_MS / 2); // took the 10 ms path, not the 1 s one
  });
});
