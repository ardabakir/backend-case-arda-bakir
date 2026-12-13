import type { Redis } from 'ioredis';
import type { Logger, ResultCache } from '../service/ports.js';

/** Fail-open: errors become a miss (read) or a logged skip (write); nothing throws. */
export class RedisResultCache implements ResultCache {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
    private readonly log: Logger,
  ) {}

  async get(key: string): Promise<string | null> {
    let raw: string | null;
    try {
      raw = await this.redis.get(key);
    } catch (err) {
      this.log.warn({ err, key }, 'cache read failed; treating as a miss');
      return null;
    }
    if (raw === null) return null;
    try {
      const value: unknown = JSON.parse(raw);
      const result = (value as { result?: unknown } | null)?.result;
      if (typeof result === 'string') return result;
    } catch {
      // a malformed entry is a miss
    }
    this.log.warn({ key }, 'malformed cache entry; treating as a miss');
    return null;
  }

  async set(key: string, result: string): Promise<void> {
    try {
      await this.redis.set(key, JSON.stringify({ result }), 'EX', this.ttlSeconds);
    } catch (err) {
      this.log.warn({ err, key }, 'cache write failed; skipped');
    }
  }
}
