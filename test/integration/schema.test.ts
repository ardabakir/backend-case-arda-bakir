// Checks the migration itself (PLAN.md section 3) against the real test database.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../helpers/env.js';

let pool: pg.Pool;
beforeAll(() => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 2 });
});
afterAll(async () => {
  await pool.end();
});

/**
 * Inserts one row with valid defaults; `over` replaces columns. Returns
 * "<SQLSTATE> <constraint or column>" on failure, or null. Naming the constraint
 * makes sure the row was rejected by the rule under test, not another one (review M1-2).
 */
async function tryInsert(over: Record<string, unknown>): Promise<string | null> {
  const row: Record<string, unknown> = {
    user_id: `schema-${randomUUID()}`,
    prompt: 'p',
    prompt_normalized: 'p',
    result: 'r',
    cached: false,
    status: 'succeeded',
    ...over,
  };
  const cols = Object.keys(row);
  const sql = `INSERT INTO generations (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`;
  try {
    await pool.query(sql, Object.values(row));
    return null;
  } catch (err) {
    const e = err as { code?: string; constraint?: string; column?: string };
    return `${e.code} ${e.constraint ?? e.column}`;
  }
}

const CHECK_VIOLATION = '23514';
const NOT_NULL_VIOLATION = '23502';

describe('generations table', () => {
  it('accepts a succeeded row and fills the defaults', async () => {
    const userId = `schema-${randomUUID()}`;
    expect(await tryInsert({ user_id: userId })).toBeNull();
    const { rows } = await pool.query(
      `SELECT id, quota_day = (now() AT TIME ZONE 'UTC')::date AS today_utc, created_at
         FROM generations WHERE user_id = $1`,
      [userId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows[0].today_utc).toBe(true);
    // timestamptz(3): stored to the millisecond, so it round-trips through a JS Date.
    const { rows: exact } = await pool.query(
      'SELECT count(*)::int AS n FROM generations WHERE user_id = $1 AND created_at = $2',
      [userId, rows[0].created_at],
    );
    expect(exact[0].n).toBe(1);
  });

  it('accepts a pending row with a lease and no result', async () => {
    expect(
      await tryInsert({ status: 'pending', result: null, lease_expires_at: new Date(Date.now() + 30_000) }),
    ).toBeNull();
  });

  it.each([
    ['an empty user_id', { user_id: '' }, `${CHECK_VIOLATION} generations_user_id_check`],
    // A lease is given, so only the status CHECK can reject this row.
    ['an unknown status', { status: 'failed', lease_expires_at: new Date() }, `${CHECK_VIOLATION} generations_status_check`],
    ['a succeeded row without a result', { result: null }, `${CHECK_VIOLATION} generations_result_when_succeeded`],
    ['a pending row without a lease', { status: 'pending', result: null }, `${CHECK_VIOLATION} generations_lease_when_pending`],
    [
      'a cached pending row',
      { status: 'pending', cached: true, result: null, lease_expires_at: new Date() },
      `${CHECK_VIOLATION} generations_cached_is_succeeded`,
    ],
    ['a NULL prompt', { prompt: null }, `${NOT_NULL_VIOLATION} prompt`],
    ['a NULL cached flag', { cached: null }, `${NOT_NULL_VIOLATION} cached`],
  ])('rejects %s', async (_name, over, expected) => {
    expect(await tryInsert(over)).toBe(expected);
  });

  // The server runs in UTC, so a plain default test couldn't tell the UTC day from
  // CURRENT_DATE. UTC+14 and UTC-12 span 26 hours, so at any moment at least one of
  // them is on a different date than UTC, and that session would catch a
  // CURRENT_DATE default (review M1-3).
  it.each(['Pacific/Kiritimati', 'Etc/GMT+12'])('defaults quota_day to the UTC day in a %s session', async (tz) => {
    const client = await pool.connect();
    try {
      await client.query(`SELECT set_config('TimeZone', $1, false)`, [tz]);
      const userId = `schema-${randomUUID()}`;
      await client.query(
        `INSERT INTO generations (user_id, prompt, prompt_normalized, result, cached, status)
         VALUES ($1, 'p', 'p', 'r', false, 'succeeded')`,
        [userId],
      );
      const { rows } = await client.query(
        `SELECT quota_day::text AS quota_day, (now() AT TIME ZONE 'UTC')::date::text AS utc_day
           FROM generations WHERE user_id = $1`,
        [userId],
      );
      expect(rows[0].quota_day).toBe(rows[0].utc_day);
    } finally {
      // Don't hand a non-UTC session back to the pool.
      await client.query('RESET TimeZone');
      client.release();
    }
  });

  it('sees at least one of those zones on a different date than UTC right now', async () => {
    const { rows } = await pool.query(
      `SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date <> (now() AT TIME ZONE 'UTC')::date
           OR (now() AT TIME ZONE 'Etc/GMT+12')::date <> (now() AT TIME ZONE 'UTC')::date AS differs`,
    );
    expect(rows[0].differs).toBe(true);
  });

  it('has the three partial indexes', async () => {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename = 'generations' AND indexname <> 'generations_pkey'
        ORDER BY indexname`,
    );
    expect(rows.map((r) => r.indexname)).toEqual([
      'generations_history_idx',
      'generations_pending_idx',
      'generations_quota_idx',
    ]);
    const def = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
    expect(def.generations_history_idx).toContain('(user_id, created_at DESC, id DESC) WHERE (status = \'succeeded\'::text)');
    expect(def.generations_quota_idx).toContain('(user_id, quota_day) WHERE (cached = false)');
    expect(def.generations_pending_idx).toContain('(user_id) WHERE (status = \'pending\'::text)');
  });
});
