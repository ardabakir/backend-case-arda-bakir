import { QUERY_TIMEOUT_MS } from './repo/pool.js';

export interface Config {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  logLevel: LogLevel;

  dailyQuota: number;
  promptMaxChars: number;
  historyDefaultLimit: number;
  historyMaxLimit: number;
  cacheTtlSeconds: number;
  providerTimeoutMs: number;
  reservationLeaseSeconds: number;
  quotaLockTimeoutMs: number;
  bodyLimitBytes: number;
  userIdMaxLength: number;
  redisCommandTimeoutMs: number;
  dbPoolMax: number;
  dbConnectionTimeoutMs: number;
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

// Env var name -> [Config key, default]. Every one must be a positive integer.
const INT_VARS = {
  PORT: ['port', 3000],
  DAILY_QUOTA: ['dailyQuota', 5],
  PROMPT_MAX_CHARS: ['promptMaxChars', 2000],
  HISTORY_DEFAULT_LIMIT: ['historyDefaultLimit', 20],
  HISTORY_MAX_LIMIT: ['historyMaxLimit', 100],
  CACHE_TTL_SECONDS: ['cacheTtlSeconds', 600],
  PROVIDER_TIMEOUT_MS: ['providerTimeoutMs', 3000],
  RESERVATION_LEASE_SECONDS: ['reservationLeaseSeconds', 30],
  QUOTA_LOCK_TIMEOUT_MS: ['quotaLockTimeoutMs', 2000],
  BODY_LIMIT_BYTES: ['bodyLimitBytes', 32768],
  USER_ID_MAX_LENGTH: ['userIdMaxLength', 255],
  REDIS_COMMAND_TIMEOUT_MS: ['redisCommandTimeoutMs', 200],
  DB_POOL_MAX: ['dbPoolMax', 5],
  DB_CONNECTION_TIMEOUT_MS: ['dbConnectionTimeoutMs', 2000],
} as const satisfies Record<string, readonly [keyof Config, number]>;

export const DEFAULT_DATABASE_URL = 'postgres://app:app@localhost:5432/app';
export const DEFAULT_REDIS_URL = 'redis://localhost:6379/0';

/** Extra time a reservation lease must outlive the worst-case request. */
const LEASE_MARGIN_MS = 5000;

/** Wait for in-flight requests on SIGTERM. Must stay below compose's stop_grace_period (10 s). */
export const SHUTDOWN_TIMEOUT_MS = 9000;

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/** Throws one ConfigError listing every problem, so a bad deploy shows them all at once. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];
  const ints: Record<string, number> = {};

  for (const [name, [key, def]] of Object.entries(INT_VARS)) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') {
      ints[key] = def;
      continue;
    }
    const value = raw.trim();
    // Digits only: rejects "1e3", "0x10", "5.0", "-1", " " that Number() would accept.
    const n = /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(n) || n < 1) {
      problems.push(`${name} must be a positive integer, got "${raw}"`);
      ints[key] = def;
    } else {
      ints[key] = n;
    }
  }

  const logLevel = (env.LOG_LEVEL?.trim() || 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) {
    problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got "${env.LOG_LEVEL}"`);
  }

  const config = {
    ...(ints as Pick<Config, (typeof INT_VARS)[keyof typeof INT_VARS][0]>),
    databaseUrl: env.DATABASE_URL?.trim() || DEFAULT_DATABASE_URL,
    redisUrl: env.REDIS_URL?.trim() || DEFAULT_REDIS_URL,
    logLevel,
  } satisfies Config;

  if (config.port > 65535) {
    problems.push(`PORT must be at most 65535, got ${config.port}`);
  }
  if (config.historyDefaultLimit > config.historyMaxLimit) {
    problems.push(
      `HISTORY_DEFAULT_LIMIT (${config.historyDefaultLimit}) must not exceed HISTORY_MAX_LIMIT (${config.historyMaxLimit})`,
    );
  }
  // Lock wait (the lease clock starts before the lock is granted) + finalize pool wait + provider.
  // The pre-reserve pool wait isn't covered; such a reservation expires through its lease.
  const longestRequestMs = config.quotaLockTimeoutMs + config.dbConnectionTimeoutMs + config.providerTimeoutMs;
  const terms =
    `QUOTA_LOCK_TIMEOUT_MS (${config.quotaLockTimeoutMs}) + DB_CONNECTION_TIMEOUT_MS ` +
    `(${config.dbConnectionTimeoutMs}) + PROVIDER_TIMEOUT_MS (${config.providerTimeoutMs})`;
  if (config.reservationLeaseSeconds * 1000 < longestRequestMs + LEASE_MARGIN_MS) {
    problems.push(
      `RESERVATION_LEASE_SECONDS (${config.reservationLeaseSeconds}) × 1000 must be at least ` +
        `${terms} + ${LEASE_MARGIN_MS}`,
    );
  }
  if (longestRequestMs >= SHUTDOWN_TIMEOUT_MS) {
    problems.push(`${terms} must be below the shutdown timeout (${SHUTDOWN_TIMEOUT_MS})`);
  }

  // The lock wait must end with Postgres's 55P03 before pg's own query timeout fires.
  if (config.quotaLockTimeoutMs >= QUERY_TIMEOUT_MS) {
    problems.push(`QUOTA_LOCK_TIMEOUT_MS (${config.quotaLockTimeoutMs}) must be below the query timeout (${QUERY_TIMEOUT_MS})`);
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
