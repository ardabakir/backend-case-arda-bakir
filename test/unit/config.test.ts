import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.js';

function problemsOf(env: Record<string, string>): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe('loadConfig', () => {
  it('uses the PLAN.md section 9 defaults when nothing is set', () => {
    expect(loadConfig({})).toEqual({
      port: 3000,
      databaseUrl: 'postgres://app:app@localhost:5432/app',
      redisUrl: 'redis://localhost:6379/0',
      logLevel: 'info',
      dailyQuota: 5,
      promptMaxChars: 2000,
      historyDefaultLimit: 20,
      historyMaxLimit: 100,
      cacheTtlSeconds: 600,
      providerTimeoutMs: 3000,
      reservationLeaseSeconds: 30,
      quotaLockTimeoutMs: 2000,
      bodyLimitBytes: 32768,
      userIdMaxLength: 255,
      redisCommandTimeoutMs: 200,
      dbPoolMax: 5,
      dbConnectionTimeoutMs: 2000,
    });
  });

  it('reads overrides', () => {
    const c = loadConfig({
      DAILY_QUOTA: '7',
      PORT: ' 8080 ',
      DATABASE_URL: 'postgres://x/y',
      REDIS_URL: 'redis://r:1/2',
      LOG_LEVEL: 'debug',
    });
    expect(c.dailyQuota).toBe(7);
    expect(c.port).toBe(8080);
    expect(c.databaseUrl).toBe('postgres://x/y');
    expect(c.redisUrl).toBe('redis://r:1/2');
    expect(c.logLevel).toBe('debug');
  });

  it('treats an empty value as unset', () => {
    expect(loadConfig({ DAILY_QUOTA: '', LOG_LEVEL: '' }).dailyQuota).toBe(5);
  });

  it.each(['0', '-1', '1.5', '1e3', '0x10', 'abc', '5 5', '99999999999999999999'])(
    'rejects %j as a positive integer',
    (value) => {
      expect(problemsOf({ DAILY_QUOTA: value })).toEqual([
        `DAILY_QUOTA must be a positive integer, got "${value}"`,
      ]);
    },
  );

  it('rejects an unknown log level', () => {
    expect(problemsOf({ LOG_LEVEL: 'loud' })[0]).toMatch(/^LOG_LEVEL must be one of/);
  });

  it('rejects a port above 65535', () => {
    expect(problemsOf({ PORT: '70000' })).toEqual(['PORT must be at most 65535, got 70000']);
  });

  it('rejects a default limit above the max limit', () => {
    expect(problemsOf({ HISTORY_DEFAULT_LIMIT: '50', HISTORY_MAX_LIMIT: '10' })[0]).toMatch(
      /HISTORY_DEFAULT_LIMIT \(50\) must not exceed HISTORY_MAX_LIMIT \(10\)/,
    );
  });

  it('accepts a default limit equal to the max', () => {
    expect(() => loadConfig({ HISTORY_DEFAULT_LIMIT: '10', HISTORY_MAX_LIMIT: '10' })).not.toThrow();
  });

  it('requires lease × 1000 >= lock wait + pool wait + provider timeout + 5000 (review F-3)', () => {
    // Defaults: 2000 + 2000 + 3000 + 5000 = 12000, so a 12 s lease is exactly enough.
    expect(() => loadConfig({ RESERVATION_LEASE_SECONDS: '12' })).not.toThrow();
    expect(problemsOf({ RESERVATION_LEASE_SECONDS: '11' })).toEqual([
      'RESERVATION_LEASE_SECONDS (11) × 1000 must be at least QUOTA_LOCK_TIMEOUT_MS (2000) + ' +
        'DB_CONNECTION_TIMEOUT_MS (2000) + PROVIDER_TIMEOUT_MS (3000) + 5000',
    ]);
    // The lock and pool waits count too, not only the provider timeout.
    expect(problemsOf({ RESERVATION_LEASE_SECONDS: '12', QUOTA_LOCK_TIMEOUT_MS: '2001' })[0]).toMatch(
      /^RESERVATION_LEASE_SECONDS \(12\)/,
    );
    expect(problemsOf({ RESERVATION_LEASE_SECONDS: '12', DB_CONNECTION_TIMEOUT_MS: '2001' })[0]).toMatch(
      /^RESERVATION_LEASE_SECONDS \(12\)/,
    );
  });

  it('requires the longest request to fit inside the 9000 ms shutdown timeout (review F-3)', () => {
    // 2000 + 2000 + 4999 = 8999: allowed; one more ms is not.
    expect(() => loadConfig({ PROVIDER_TIMEOUT_MS: '4999' })).not.toThrow();
    expect(problemsOf({ PROVIDER_TIMEOUT_MS: '5000' })).toEqual([
      'QUOTA_LOCK_TIMEOUT_MS (2000) + DB_CONNECTION_TIMEOUT_MS (2000) + PROVIDER_TIMEOUT_MS (5000) ' +
        'must be below the shutdown timeout (9000)',
    ]);
    expect(problemsOf({ DB_CONNECTION_TIMEOUT_MS: '5000' })[0]).toMatch(/must be below the shutdown timeout/);
    // A long provider timeout breaks both rules at once.
    expect(problemsOf({ PROVIDER_TIMEOUT_MS: '30000' })).toHaveLength(2);
  });

  it('requires QUOTA_LOCK_TIMEOUT_MS below the 5000 ms query timeout', () => {
    // Short provider and pool timeouts keep the shutdown rule out of the way.
    const short = { PROVIDER_TIMEOUT_MS: '1000', DB_CONNECTION_TIMEOUT_MS: '1000' };
    expect(() => loadConfig({ ...short, QUOTA_LOCK_TIMEOUT_MS: '4999' })).not.toThrow();
    expect(problemsOf({ ...short, QUOTA_LOCK_TIMEOUT_MS: '5000' })).toEqual([
      'QUOTA_LOCK_TIMEOUT_MS (5000) must be below the query timeout (5000)',
    ]);
  });

  it('reports every problem at once', () => {
    expect(problemsOf({ DAILY_QUOTA: 'x', DB_POOL_MAX: '0', LOG_LEVEL: 'nope' })).toHaveLength(3);
  });
});
