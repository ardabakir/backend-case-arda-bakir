// Runs once before the integration tests (PLAN.md section 7, R2-H1, R2-M6):
// migrate the test database, empty it, and flush the test Redis DB.
// There are no per-test wipes: each test uses its own user ID and prompts.
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { Redis } from 'ioredis';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './helpers/env.js';

// Held for the whole test run, so a second run started meanwhile waits instead of
// truncating the tables under the first one's tests (review M1-1). Any constant
// works as long as nothing else uses it; it differs from node-pg-migrate's own lock.
const TEST_RUN_LOCK_ID = 727_001;

const DOCKER_HINT =
  'Integration tests need Postgres and Redis: run `docker compose up -d` first ' +
  '(or `npm run test:unit` for the tests that need no Docker).';

function withHint(what: string, err: unknown): Error {
  // "localhost" resolves to IPv4 and IPv6, so a refused connect is an AggregateError
  // with an empty message; its code (ECONNREFUSED) is the useful part.
  const e = err as { message?: string; code?: string };
  return new Error(`${what}: ${e.message || e.code || String(err)}\n${DOCKER_HINT}`, { cause: err });
}

export default async function setup(): Promise<() => Promise<void>> {
  // TRUNCATE and FLUSHDB are destructive: refuse anything that isn't clearly a test target.
  const dbName = new URL(TEST_DATABASE_URL).pathname.slice(1);
  if (!dbName.endsWith('_test')) {
    throw new Error(`TEST_DATABASE_URL must point at a *_test database, got "${dbName}"`);
  }
  const redisDb = new URL(TEST_REDIS_URL).pathname.slice(1);
  if (redisDb === '' || redisDb === '0') {
    throw new Error(`TEST_REDIS_URL must select a Redis DB other than 0, got "${TEST_REDIS_URL}"`);
  }

  // This client keeps the run lock until teardown.
  const lockClient = new pg.Client({ connectionString: TEST_DATABASE_URL, connectionTimeoutMillis: 3000 });
  try {
    await lockClient.connect();
  } catch (err) {
    throw withHint(`cannot connect to the test database (${TEST_DATABASE_URL})`, err);
  }
  await lockClient.query('SELECT pg_advisory_lock($1)', [TEST_RUN_LOCK_ID]);

  try {
    await runner({
      databaseUrl: TEST_DATABASE_URL,
      dir: 'migrations',
      direction: 'up',
      migrationsTable: 'pgmigrations',
      log: () => {},
    });
    await lockClient.query('TRUNCATE generations');

    const redis = new Redis(TEST_REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 3000 });
    redis.on('error', () => {}); // the failure is reported below; don't crash on the event
    try {
      await redis.connect();
      await redis.flushdb();
    } catch (err) {
      throw withHint(`cannot reach the test Redis (${TEST_REDIS_URL})`, err);
    } finally {
      redis.disconnect();
    }
  } catch (err) {
    await lockClient.end();
    throw err;
  }

  // Teardown: Vitest calls this after the last integration test.
  return async () => {
    await lockClient.query('SELECT pg_advisory_unlock($1)', [TEST_RUN_LOCK_ID]);
    await lockClient.end();
  };
}
