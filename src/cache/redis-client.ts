import { Redis } from 'ioredis';
import type { Config } from '../config.js';

export interface RedisLogger {
  info(msg: string): void;
  error(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/** No reply bytes for this long while commands are pending = a hung Redis; the socket is dropped. */
export const REDIS_SOCKET_TIMEOUT_MS = 1000;

/**
 * Fail-fast client: no offline queue, so commands fail at once while Redis is down.
 * lazyConnect: the caller decides when to connect.
 */
export function createRedisClient(
  config: Pick<Config, 'redisUrl' | 'redisCommandTimeoutMs'>,
  log: RedisLogger,
): Redis {
  const redis = new Redis(config.redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    commandTimeout: config.redisCommandTimeoutMs,
    connectTimeout: 2000,
    socketTimeout: REDIS_SOCKET_TIMEOUT_MS,
  });
  // Without a listener, an 'error' event would crash the process.
  redis.on('error', (err) => log.error({ err }, 'redis error'));
  redis.on('ready', () => log.info('redis connected'));
  return redis;
}

/** If Redis is down, the service still starts without the cache; ioredis keeps retrying. */
export async function connectRedis(redis: Redis, log: RedisLogger): Promise<boolean> {
  try {
    await redis.connect();
    return true;
  } catch (err) {
    log.warn({ err }, 'redis unavailable at startup; continuing without the cache');
    return false;
  }
}
