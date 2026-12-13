// The pool's settings and its idle-error logging (no database needed: a pg
// pool only connects on the first query).
import { describe, expect, it } from 'vitest';
import { createPool, isQueryTimeout, QUERY_TIMEOUT_MS } from '../../../src/repo/pool.js';
import { loadConfig } from '../../../src/config.js';

describe('createPool', () => {
  it('sets a client-side query timeout of QUERY_TIMEOUT_MS', async () => {
    const pool = createPool(loadConfig({}), { error() {} });
    expect((pool as unknown as { options: { query_timeout: number } }).options.query_timeout).toBe(QUERY_TIMEOUT_MS);
    expect(QUERY_TIMEOUT_MS).toBe(5000);
    await pool.end();
  });

  it('logs only message and code of an idle-client error, not the attached client (M3-5)', async () => {
    const logged: object[] = [];
    const pool = createPool(loadConfig({}), { error: (obj) => logged.push(obj) });
    const err = Object.assign(new Error('terminating connection due to administrator command'), {
      code: '57P01',
      client: { connectionParameters: { host: 'postgres' } },
    });
    pool.emit('error', err);
    expect(logged).toEqual([{ err: { message: err.message, code: '57P01' } }]);
    await pool.end();
  });
});

describe('isQueryTimeout', () => {
  it("recognises pg's query timeout error only", () => {
    expect(isQueryTimeout(new Error('Query read timeout'))).toBe(true);
    expect(isQueryTimeout(new Error('timeout exceeded when trying to connect'))).toBe(false);
    expect(isQueryTimeout('Query read timeout')).toBe(false);
  });
});
