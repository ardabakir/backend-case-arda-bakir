// RedisResultCache against the real test Redis (DB 1).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { connectRedis, createRedisClient } from '../../src/cache/redis-client.js';
import { RedisResultCache } from '../../src/cache/result-cache.js';
import { TEST_REDIS_URL } from '../helpers/env.js';
import { RecordingLogger } from '../helpers/fakes.js';

const silent = { info() {}, warn() {}, error() {} };
let redis: Redis;
let cache: RedisResultCache;
let log: RecordingLogger;

beforeAll(async () => {
  redis = createRedisClient({ redisUrl: TEST_REDIS_URL, redisCommandTimeoutMs: 200 }, silent);
  expect(await connectRedis(redis, silent)).toBe(true);
  log = new RecordingLogger();
  cache = new RedisResultCache(redis, 600, log);
});
afterAll(() => redis.disconnect());

const key = () => `gen:v1:test-${randomUUID()}`;

describe('RedisResultCache', () => {
  it('stores { result } as JSON with the TTL and reads it back', async () => {
    const k = key();
    await cache.set(k, 'Sonuç: merhaba');
    expect(await redis.get(k)).toBe('{"result":"Sonuç: merhaba"}');
    const ttl = await redis.ttl(k);
    expect(ttl).toBeGreaterThan(590);
    expect(ttl).toBeLessThanOrEqual(600);
    expect(await cache.get(k)).toBe('Sonuç: merhaba');
  });

  it('returns null for a missing key', async () => {
    expect(await cache.get(key())).toBeNull();
  });

  it('treats a malformed entry as a miss', async () => {
    const k1 = key();
    const k2 = key();
    await redis.set(k1, 'not json');
    await redis.set(k2, '{"result":42}');
    expect(await cache.get(k1)).toBeNull();
    expect(await cache.get(k2)).toBeNull();
  });
});
