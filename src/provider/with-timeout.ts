import type { AiProvider } from './types.js';

/** Our own deadline fired. Only this maps to 504; other provider errors are 502. */
export class ProviderTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    options?: { cause?: unknown },
  ) {
    super(`provider did not answer within ${timeoutMs} ms`, options);
    this.name = 'ProviderTimeoutError';
  }
}

/**
 * The provider gets a signal that aborts after `timeoutMs` or with the caller's signal.
 * The call is also raced against it, so a provider that ignores the signal still fails on time.
 */
export function withTimeout(provider: AiProvider, timeoutMs: number): AiProvider {
  return {
    async generate(prompt: string, signal?: AbortSignal): Promise<string> {
      const deadline = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
      // Already aborted: the 'abort' event won't fire again, so don't start at all.
      if (combined.aborted) throw combined.reason;

      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(combined.reason);
        combined.addEventListener('abort', onAbort, { once: true });
      });

      try {
        // race subscribes to both, so the loser's later rejection isn't unhandled.
        return await Promise.race([provider.generate(prompt, combined), aborted]);
      } catch (err) {
        // Decide by which signal fired, not which promise rejected first; a caller abort isn't a timeout.
        if (deadline.aborted && !signal?.aborted) {
          throw new ProviderTimeoutError(timeoutMs, { cause: err });
        }
        throw err;
      } finally {
        if (onAbort) combined.removeEventListener('abort', onAbort);
      }
    },
  };
}
