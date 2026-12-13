import pg from 'pg';
import type { Config } from '../config.js';

export interface ErrorLogger {
  error(obj: object, msg: string): void;
}

/**
 * Client-side limit per query, for a Postgres that hangs with the socket open.
 * Must exceed QUOTA_LOCK_TIMEOUT_MS so a lock wait ends with Postgres's 55P03 first.
 */
export const QUERY_TIMEOUT_MS = 5000;

/** pg gives this error no code, only the message. */
export function isQueryTimeout(err: unknown): boolean {
  return err instanceof Error && err.message === 'Query read timeout';
}

export function createPool(
  config: Pick<Config, 'databaseUrl' | 'dbPoolMax' | 'dbConnectionTimeoutMs'>,
  log: ErrorLogger,
): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    connectionTimeoutMillis: config.dbConnectionTimeoutMs,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  // An unhandled 'error' event crashes the process, so a DB restart would kill every instance.
  // Only message and code are logged: err.client would add kilobytes to each line.
  pool.on('error', (err) =>
    log.error({ err: { message: err.message, code: (err as { code?: string }).code } }, 'postgres idle client error'),
  );
  return pool;
}
