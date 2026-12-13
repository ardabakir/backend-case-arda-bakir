// Builds the real app against the test Postgres and Redis (PLAN.md section 7).
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import type { Redis } from 'ioredis';
import { buildApp } from '../../src/app.js';
import { connectRedis, createRedisClient } from '../../src/cache/redis-client.js';
import { RedisResultCache } from '../../src/cache/result-cache.js';
import { loadConfig, type Config } from '../../src/config.js';
import type { AiProvider } from '../../src/provider/types.js';
import { PgGenerationRepository } from '../../src/repo/generation-repository.js';
import { createPool } from '../../src/repo/pool.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './env.js';

export interface TestApp {
  app: FastifyInstance;
  /** The app's own pool; tests may use it to count rows. */
  pool: pg.Pool;
  redis: Redis;
  config: Config;
  close(): Promise<void>;
}

const silent = { info() {}, warn() {}, error() {} };

/**
 * An app with its own pool and Redis client. Awaits the Redis connection, so the
 * first request can't race it (R2-M4). `env` overrides config variables.
 */
export async function createTestApp(provider: AiProvider, env: Record<string, string> = {}): Promise<TestApp> {
  const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, ...env });
  const pool = createPool(config, silent);
  const redis = createRedisClient(config, silent);
  if (!(await connectRedis(redis, silent))) {
    throw new Error(`cannot reach the test Redis (${TEST_REDIS_URL}); run docker compose up -d`);
  }
  const app = buildApp({
    config,
    repo: new PgGenerationRepository(pool, config),
    cache: new RedisResultCache(redis, config.cacheTtlSeconds, silent),
    provider,
  });
  await app.ready();
  return {
    app,
    pool,
    redis,
    config,
    async close() {
      await app.close();
      await pool.end();
      redis.disconnect();
    },
  };
}

/** POST /v1/generations through Fastify's in-process inject (no network). */
export function postGeneration(app: FastifyInstance, userId: string | undefined, body: unknown) {
  return app.inject({
    method: 'POST',
    url: '/v1/generations',
    headers: {
      'content-type': 'application/json',
      ...(userId === undefined ? {} : { 'x-user-id': userId }),
    },
    payload: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** GET /v1/generations through inject; `query` values are URL-encoded. */
export function getGenerations(app: FastifyInstance, userId: string | undefined, query: Record<string, string> = {}) {
  return app.inject({
    method: 'GET',
    url: '/v1/generations',
    query,
    headers: userId === undefined ? {} : { 'x-user-id': userId },
  });
}

/** Rows of one user: all, and the ones that count toward the quota. */
export async function countRows(pool: pg.Pool, userId: string): Promise<{ total: number; quota: number }> {
  const { rows } = await pool.query<{ total: number; quota: number }>(
    `SELECT count(*)::int AS total, (count(*) FILTER (WHERE NOT cached))::int AS quota
       FROM generations WHERE user_id = $1`,
    [userId],
  );
  return rows[0]!;
}
