import type { AiProvider } from '../../src/provider/types.js';

export interface PendingCall {
  prompt: string;
  signal: AbortSignal | undefined;
  resolve(result: string): void;
  reject(err: unknown): void;
}

/**
 * A provider the test drives by hand (brief section 7: "a separate test
 * implementation that lets you control the provider"). Each call stays pending
 * until the test resolves or rejects it, so a test can wait until N calls are in
 * flight, then release them (R2-L7). With { autoResolve: true } every call
 * succeeds at once with "Sonuç: <prompt>", for tests that only count calls.
 *
 * Like a real provider it honours the signal: an abort rejects the pending call.
 */
export class ControllableProvider implements AiProvider {
  readonly calls: PendingCall[] = [];
  private waiters: { n: number; wake: () => void }[] = [];

  private autoResolve: boolean;

  constructor(options: { autoResolve?: boolean } = {}) {
    this.autoResolve = options.autoResolve ?? false;
  }

  get callCount(): number {
    return this.calls.length;
  }

  generate(prompt: string, signal?: AbortSignal): Promise<string> {
    // An already-aborted signal rejects at once and the call isn't recorded.
    if (signal?.aborted) return Promise.reject(signal.reason);
    let call!: PendingCall;
    const promise = new Promise<string>((resolve, reject) => {
      call = { prompt, signal, resolve, reject };
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    this.calls.push(call);
    if (this.autoResolve) call.resolve(`Sonuç: ${prompt}`);
    this.waiters = this.waiters.filter((w) => {
      if (this.calls.length < w.n) return true;
      w.wake();
      return false;
    });
    return promise;
  }

  /** Resolves once at least `n` calls have been made. */
  waitForCalls(n: number): Promise<void> {
    if (this.calls.length >= n) return Promise.resolve();
    return new Promise((wake) => this.waiters.push({ n, wake }));
  }

  /** Resolves every call made so far with "Sonuç: <prompt>". Settled calls ignore it. */
  resolveAll(): void {
    for (const c of this.calls) c.resolve(`Sonuç: ${c.prompt}`);
  }

  /**
   * Resolves every call made so far and every later one at once. A test that
   * expects no more calls uses this, so an unexpected late call (a regression)
   * fails on an assertion instead of hanging until the test timeout.
   */
  releaseAll(): void {
    this.autoResolve = true;
    this.resolveAll();
  }
}
