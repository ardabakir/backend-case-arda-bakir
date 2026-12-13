// The quota SQL against the real test database (PLAN.md sections 4 and 7).
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgGenerationRepository } from '../../src/repo/generation-repository.js';
import { TEST_DATABASE_URL } from '../helpers/env.js';
import { countRows } from '../helpers/test-app.js';

let pool: pg.Pool;
let repo: PgGenerationRepository;
const config = { dailyQuota: 5, quotaLockTimeoutMs: 2000, reservationLeaseSeconds: 30 };

beforeAll(() => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 10 });
  repo = new PgGenerationRepository(pool, config);
});
afterAll(async () => {
  await pool.end();
});

const newUser = () => `repo-${randomUUID()}`;
const input = (userId: string, n: number | string = randomUUID()) => ({
  userId,
  prompt: `P ${n}`,
  promptNormalized: `p ${n}`,
});

async function reservedId(userId: string): Promise<string> {
  const r = await repo.reserve(input(userId));
  if (r.kind !== 'reserved') throw new Error('expected a reservation');
  return r.id;
}

describe('reserve', () => {
  it('allows DAILY_QUOTA reservations, then quota_exceeded', async () => {
    const user = newUser();
    for (let i = 0; i < 5; i++) expect((await repo.reserve(input(user, i))).kind).toBe('reserved');
    expect(await repo.reserve(input(user, 5))).toEqual({ kind: 'quota_exceeded' });
    expect(await countRows(pool, user)).toEqual({ total: 5, quota: 5 });
  });

  it('under 10 concurrent reservations for one user, exactly 5 succeed', async () => {
    const user = newUser();
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => repo.reserve(input(user, i))));
    expect(results.filter((r) => r.kind === 'reserved')).toHaveLength(5);
    expect(results.filter((r) => r.kind === 'quota_exceeded')).toHaveLength(5);
    expect(await countRows(pool, user)).toEqual({ total: 5, quota: 5 });
  });

  it('does not count cached rows or rows from another day or another user', async () => {
    const user = newUser();
    for (let i = 0; i < 5; i++) await repo.insertCached({ ...input(user, i), result: 'r' });
    await pool.query(
      `INSERT INTO generations (user_id, prompt, prompt_normalized, result, cached, status, quota_day)
       SELECT $1, 'old', 'old', 'r', false, 'succeeded', (now() AT TIME ZONE 'UTC')::date - 1
         FROM generate_series(1, 5)`,
      [user],
    );
    for (let i = 0; i < 5; i++) await reservedId(newUser());
    for (let i = 0; i < 5; i++) expect((await repo.reserve(input(user))).kind).toBe('reserved');
    expect((await repo.reserve(input(user))).kind).toBe('quota_exceeded');
  });

  it('waits on the per-user advisory lock and fails with 55P03 after the lock timeout', async () => {
    const user = newUser();
    const quick = new PgGenerationRepository(pool, { ...config, quotaLockTimeoutMs: 100 });
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [user]);
      await expect(quick.reserve(input(user))).rejects.toMatchObject({ code: '55P03' });
      // Another user's lock is independent.
      expect((await quick.reserve(input(newUser()))).kind).toBe('reserved');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    // The lock is gone with the transaction; the failed attempt left no row behind.
    expect(await countRows(pool, user)).toEqual({ total: 0, quota: 0 });
    expect((await quick.reserve(input(user))).kind).toBe('reserved');
  });

  it('serializes reservations: a waiter continues as soon as the lock holder commits', async () => {
    const user = newUser();
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [user]);
      // Fill the quota inside the lock holder's transaction.
      await holder.query(
        `INSERT INTO generations (user_id, prompt, prompt_normalized, result, cached, status)
         SELECT $1, 'p', 'p', 'r', false, 'succeeded' FROM generate_series(1, 5)`,
        [user],
      );
      let settled = false;
      const waiting = repo.reserve(input(user)).finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 50));
      expect(settled).toBe(false); // still blocked on the lock
      await holder.query('COMMIT');
      // The waiter counts after the commit, so it sees all 5 rows.
      expect(await waiting).toEqual({ kind: 'quota_exceeded' });
    } finally {
      holder.release();
    }
  });

  it('sets lock_timeout for its own transaction only, never for the next user of the connection (R2-M1)', async () => {
    // One connection, so the SHOW below runs on the very connection reserve() used.
    const single = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
    try {
      const { rows: before } = await single.query<{ lock_timeout: string }>('SHOW lock_timeout');
      expect((await new PgGenerationRepository(single, config).reserve(input(newUser()))).kind).toBe('reserved');
      const { rows: after } = await single.query<{ lock_timeout: string }>('SHOW lock_timeout');
      expect(after[0]!.lock_timeout).toBe(before[0]!.lock_timeout);
      expect(after[0]!.lock_timeout).not.toBe('2s');
    } finally {
      await single.end();
    }
  });

  it('on a query timeout (Postgres not answering): rejects at once and destroys the connection', async () => {
    const user = newUser();
    // A 100 ms client-side query timeout, below the 2 s lock timeout: the blocked
    // lock wait stands in for a Postgres that stopped answering.
    const stalled = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1, query_timeout: 100 });
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [user]);
      const started = performance.now();
      await expect(new PgGenerationRepository(stalled, config).reserve(input(user))).rejects.toThrow(
        'Query read timeout',
      );
      // No ROLLBACK attempt (it would wait another full timeout on the stalled connection).
      expect(performance.now() - started).toBeLessThan(1000);
      // The connection was destroyed, not put back in the pool.
      expect(stalled.totalCount).toBe(0);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await stalled.end();
    }
    expect(await countRows(pool, user)).toEqual({ total: 0, quota: 0 });
  });

  it('deletes expired pending reservations, so a crashed request frees its slot', async () => {
    const user = newUser();
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await reservedId(user));
    // Simulate 5 crashed requests whose leases ran out.
    await pool.query(
      `UPDATE generations SET lease_expires_at = now() - interval '1 second' WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    expect((await repo.reserve(input(user))).kind).toBe('reserved');
    expect(await countRows(pool, user)).toEqual({ total: 1, quota: 1 });
  });

  it('keeps pending reservations whose lease is still running', async () => {
    const user = newUser();
    for (let i = 0; i < 5; i++) await reservedId(user);
    expect((await repo.reserve(input(user))).kind).toBe('quota_exceeded');
    expect(await countRows(pool, user)).toEqual({ total: 5, quota: 5 });
  });

  it('inserts a pending row with a lease of RESERVATION_LEASE_SECONDS', async () => {
    const user = newUser();
    const id = await reservedId(user);
    const { rows } = await pool.query(
      `SELECT status, result, cached, extract(epoch FROM lease_expires_at - now()) AS lease_s
         FROM generations WHERE id = $1`,
      [id],
    );
    expect(rows[0]).toMatchObject({ status: 'pending', result: null, cached: false });
    expect(Number(rows[0].lease_s)).toBeGreaterThan(28);
    expect(Number(rows[0].lease_s)).toBeLessThanOrEqual(30);
  });
});

describe('finalize and release', () => {
  it('finalize marks the row succeeded and returns it', async () => {
    const user = newUser();
    const id = await reservedId(user);
    const g = await repo.finalize(id, 'Sonuç: x');
    expect(g).toMatchObject({ id, result: 'Sonuç: x', cached: false });
    expect(g!.createdAt).toBeInstanceOf(Date);
    const { rows } = await pool.query('SELECT status, lease_expires_at FROM generations WHERE id = $1', [id]);
    expect(rows[0]).toEqual({ status: 'succeeded', lease_expires_at: null });
    // A second finalize finds no pending row.
    expect(await repo.finalize(id, 'again')).toBeNull();
  });

  it('finalize returns null when the lease expired and the row was cleaned up', async () => {
    const user = newUser();
    const id = await reservedId(user);
    await pool.query(`UPDATE generations SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await reservedId(user); // the next reservation cleans up the expired row
    expect(await repo.finalize(id, 'late')).toBeNull();
    expect(await countRows(pool, user)).toEqual({ total: 1, quota: 1 });
  });

  it('release deletes a pending row and frees the slot', async () => {
    const user = newUser();
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await reservedId(user));
    await repo.release(ids[0]!);
    expect(await countRows(pool, user)).toEqual({ total: 4, quota: 4 });
    expect((await repo.reserve(input(user))).kind).toBe('reserved');
  });

  it('release never deletes a succeeded row', async () => {
    const user = newUser();
    const id = await reservedId(user);
    await repo.finalize(id, 'r');
    await repo.release(id);
    expect(await countRows(pool, user)).toEqual({ total: 1, quota: 1 });
  });

  it('insertCached saves a succeeded, cached row that costs no quota', async () => {
    const user = newUser();
    const g = await repo.insertCached({ ...input(user, 'c'), result: 'Sonuç: p c' });
    expect(g).toMatchObject({ prompt: 'P c', result: 'Sonuç: p c', cached: true });
    expect(await countRows(pool, user)).toEqual({ total: 1, quota: 0 });
  });
});

describe('listByUser (keyset paging, PLAN.md section 2)', () => {
  /**
   * Inserts succeeded rows for one user directly, with deliberately tied
   * created_at values (one per entry of `msOffsets`, from a fixed base time).
   * Returns their ids in the expected order: created_at DESC, id DESC.
   */
  async function insertRows(userId: string, msOffsets: number[]): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO generations (user_id, prompt, prompt_normalized, result, cached, status, created_at)
       SELECT $1, 'p' || o, 'p' || o, 'r' || o, false, 'succeeded',
              timestamptz '2026-01-01 00:00:00.000+00' + o * interval '1 millisecond'
         FROM unnest($2::int[]) AS o
       RETURNING id`,
      [userId, msOffsets],
    );
    const { rows: ordered } = await pool.query<{ id: string }>(
      `SELECT id FROM generations WHERE id = ANY($1::uuid[]) ORDER BY created_at DESC, id DESC`,
      [rows.map((r) => r.id)],
    );
    return ordered.map((r) => r.id);
  }

  async function pageThrough(userId: string, size: number): Promise<string[][]> {
    const pages: string[][] = [];
    let cursor: { createdAt: Date; id: string } | undefined;
    for (;;) {
      const rows = await repo.listByUser(userId, size, cursor);
      if (rows.length === 0) break;
      pages.push(rows.map((r) => r.id));
      const last = rows.at(-1)!;
      cursor = { createdAt: last.createdAt, id: last.id };
    }
    return pages;
  }

  it('pages through tied created_at values: every row exactly once, in order', async () => {
    const user = newUser();
    // 9 rows: 4 share one timestamp, 3 another, 2 a third (a .5xx ms value too).
    const expected = await insertRows(user, [7, 7, 7, 7, 500, 500, 500, 999, 999]);
    const pages = await pageThrough(user, 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2, 2, 2, 1]);
    expect(pages.flat()).toEqual(expected);
  });

  it('the cursor compares at exact millisecond precision', async () => {
    const user = newUser();
    // 1 ms apart: any rounding of the cursor timestamp would skip or repeat a row.
    const expected = await insertRows(user, [1, 2, 3, 4, 5]);
    expect((await pageThrough(user, 1)).flat()).toEqual(expected);
  });

  it('returns created_at as a Date with milliseconds and the row fields', async () => {
    const user = newUser();
    const [id] = await insertRows(user, [123]);
    const [g] = await repo.listByUser(user, 10);
    expect(g).toEqual({ id, prompt: 'p123', result: 'r123', cached: false, createdAt: new Date('2026-01-01T00:00:00.123Z') });
  });

  it('honours the limit', async () => {
    const user = newUser();
    const expected = await insertRows(user, [1, 2, 3, 4, 5]);
    expect((await repo.listByUser(user, 3)).map((g) => g.id)).toEqual(expected.slice(0, 3));
  });

  it('skips pending rows and other users, and returns [] for no history', async () => {
    const user = newUser();
    const other = newUser();
    const expected = await insertRows(user, [1, 2]);
    await insertRows(other, [3, 4]);
    await reservedId(user); // pending, newer than every row above
    expect((await repo.listByUser(user, 10)).map((g) => g.id)).toEqual(expected);
    expect(await repo.listByUser(newUser(), 10)).toEqual([]);
  });
});
