import { setTimeout as sleep } from 'node:timers/promises';
import type { AiProvider } from './types.js';

export interface FakeProviderTimings {
  /** Normal and "error…" prompts. */
  delayMs: number;
  /** "slow…" prompts. */
  slowMs: number;
  /** "timeout…" prompts: longer than the service's timeout, so the call is cut off. */
  hangMs: number;
}

/** Constants, not config; tests pass tiny ones. */
export const FAKE_PROVIDER_TIMINGS: FakeProviderTimings = {
  delayMs: 300,
  slowMs: 2000,
  hangMs: 30_000,
};

export class FakeProviderError extends Error {
  constructor() {
    super('fake provider failure');
    this.name = 'FakeProviderError';
  }
}

/** Gets the normalized prompt, so "TIMEOUT x" and "timeout x" behave the same. */
export class FakeAiProvider implements AiProvider {
  constructor(private readonly timings: FakeProviderTimings = FAKE_PROVIDER_TIMINGS) {}

  async generate(prompt: string, signal?: AbortSignal): Promise<string> {
    const opts = signal ? { signal } : undefined;
    if (prompt.startsWith('timeout')) {
      // Rejects (and clears the timer) as soon as the signal aborts.
      await sleep(this.timings.hangMs, undefined, opts);
    } else if (prompt.startsWith('slow')) {
      await sleep(this.timings.slowMs, undefined, opts);
    } else {
      await sleep(this.timings.delayMs, undefined, opts);
      if (prompt.startsWith('error')) throw new FakeProviderError();
    }
    return `Sonuç: ${prompt}`;
  }
}
