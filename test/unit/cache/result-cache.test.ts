// RedisResultCache with Redis unreachable: no Docker needed. The happy path
// against a real Redis is in test/integration/cache.test.ts.
import { afterAll, describe, expect, it } from 'vitest';
import { createRedisClient } from '../../../src/cache/redis-client.js';
import { RedisResultCache } from '../../../src/cache/result-cache.js';
import { RecordingLogger } from '../../helpers/fakes.js';

const silent = { info() {}, warn() {}, error() {} };
// Port 1: nothing listens there, and the client is never connected.
const redis = createRedisClient({ redisUrl: 'redis://127.0.0.1:1/1', redisCommandTimeoutMs: 200 }, silent);
afterAll(() => redis.disconnect());

describe('RedisResultCache with Redis down', () => {
  it('get() is a miss, logged, and fails fast', async () => {
    const log = new RecordingLogger();
    const cache = new RedisResultCache(redis, 600, log);
    const t = performance.now();
    await expect(cache.get('gen:v1:x')).resolves.toBeNull();
    expect(performance.now() - t).toBeLessThan(100);
    expect(log.lines).toMatchObject([{ level: 'warn' }]);
  });

  it('set() does not throw, and logs', async () => {
    const log = new RecordingLogger();
    const cache = new RedisResultCache(redis, 600, log);
    await expect(cache.set('gen:v1:x', 'r')).resolves.toBeUndefined();
    expect(log.lines).toMatchObject([{ level: 'warn' }]);
  });
});
