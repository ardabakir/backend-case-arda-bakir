import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { buildApp } from './app.js';
import { connectRedis, createRedisClient } from './cache/redis-client.js';
import { RedisResultCache } from './cache/result-cache.js';
import { ConfigError, loadConfig, SHUTDOWN_TIMEOUT_MS, type Config } from './config.js';
import { FakeAiProvider, FAKE_PROVIDER_TIMINGS } from './provider/fake.js';
import { PgGenerationRepository } from './repo/generation-repository.js';
import { createPool } from './repo/pool.js';

function readConfig(): Config {
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

async function main(): Promise<void> {
  const config = readConfig();
  const log = pino({ level: config.logLevel });

  const pool = createPool(config, log);
  const redis = createRedisClient(config, log);
  let app: FastifyInstance | undefined;

  // Registered before the slow startup: as PID 1, node ignores a SIGTERM with no handler.
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down: waiting for in-flight requests');

    // Exit anyway before Docker's SIGKILL; unref() so this timer alone doesn't keep the process alive.
    setTimeout(() => {
      log.error('shutdown timed out; exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    try {
      // app is undefined if the signal came before startup finished.
      await app?.close();
      await pool.end();
      // quit() waits for pending replies; if Redis is down there are none to wait for.
      if (redis.status === 'ready') await redis.quit();
      else redis.disconnect();
      log.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.once('SIGTERM', (s) => void shutdown(s));
  process.once('SIGINT', (s) => void shutdown(s));

  // A DB down at startup is logged, not fatal: requests get 503 until it is back.
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    log.error({ err }, 'postgres unreachable at startup');
  }
  await connectRedis(redis, log);

  // A signal arrived during startup: shutdown() is closing everything; don't listen.
  if (shuttingDown) return;
  app = buildApp({
    config,
    logger: log,
    repo: new PgGenerationRepository(pool, config),
    cache: new RedisResultCache(redis, config.cacheTtlSeconds, log),
    provider: new FakeAiProvider(FAKE_PROVIDER_TIMINGS),
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
}

main().catch((err: unknown) => {
  console.error('fatal startup error', err);
  process.exit(1);
});
