import type pg from 'pg';
import type { Config } from '../config.js';
import type { Cursor } from '../domain/cursor.js';
import type { Generation } from '../domain/generation.js';
import type { GenerationRepository, NewGeneration, ReserveResult } from '../service/ports.js';
import { isQueryTimeout } from './pool.js';

type RepoConfig = Pick<Config, 'dailyQuota' | 'quotaLockTimeoutMs' | 'reservationLeaseSeconds'>;

interface GenerationRow {
  id: string;
  prompt: string;
  result: string;
  cached: boolean;
  created_at: Date;
}

const RETURNING = 'RETURNING id, prompt, result, cached, created_at';

function toGeneration(row: GenerationRow): Generation {
  return { id: row.id, prompt: row.prompt, result: row.result, cached: row.cached, createdAt: row.created_at };
}

/**
 * Partial-index predicates (status = 'pending', cached = false, ...) are literals, not $n:
 * with a $n, Postgres can't prove a reusable plan matches the partial index.
 */
export class PgGenerationRepository implements GenerationRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly config: RepoConfig,
  ) {}

  async insertCached(input: NewGeneration & { result: string }): Promise<Generation> {
    const { rows } = await this.pool.query<GenerationRow>(
      `INSERT INTO generations (user_id, prompt, prompt_normalized, result, cached, status)
       VALUES ($1, $2, $3, $4, true, 'succeeded')
       ${RETURNING}`,
      [input.userId, input.prompt, input.promptNormalized, input.result],
    );
    return toGeneration(rows[0]!);
  }

  /**
   * The per-user advisory lock lives in Postgres, so it serializes one user's reservations
   * across all instances. It is released at COMMIT/ROLLBACK, never held during the provider call.
   */
  async reserve(input: NewGeneration): Promise<ReserveResult> {
    // A transaction must run all its statements on one checked-out connection.
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      // true = transaction-local, so it never leaks to the next pool user.
      // A longer lock wait fails with 55P03 -> 503 service_busy.
      await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${this.config.quotaLockTimeoutMs}ms`]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [input.userId]);

      // Expired reservations (e.g. a crash mid-call) give their slot back.
      await client.query(
        `DELETE FROM generations
          WHERE user_id = $1 AND status = 'pending' AND lease_expires_at < now()`,
        [input.userId],
      );

      // Counts pending and succeeded rows; "today" is the DB clock's UTC date.
      // ::int because pg returns bigint as a string.
      const { rows } = await client.query<{ used: number }>(
        `SELECT count(*)::int AS used FROM generations
          WHERE user_id = $1 AND cached = false
            AND quota_day = (now() AT TIME ZONE 'UTC')::date`,
        [input.userId],
      );
      if (rows[0]!.used >= this.config.dailyQuota) {
        await client.query('ROLLBACK');
        return { kind: 'quota_exceeded' };
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO generations (user_id, prompt, prompt_normalized, cached, status, lease_expires_at)
         VALUES ($1, $2, $3, false, 'pending', now() + make_interval(secs => $4))
         RETURNING id`,
        [input.userId, input.prompt, input.promptNormalized, this.config.reservationLeaseSeconds],
      );
      await client.query('COMMIT');
      return { kind: 'reserved', id: inserted.rows[0]!.id };
    } catch (err) {
      if (isQueryTimeout(err)) {
        // A ROLLBACK would wait another full timeout behind the stalled query: destroy the connection.
        broken = err as Error;
        throw err;
      }
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        broken = rollbackErr as Error;
      }
      throw err;
    } finally {
      // release(err) destroys the connection instead of reusing it.
      client.release(broken);
    }
  }

  async finalize(id: string, result: string): Promise<Generation | null> {
    // No row comes back if the lease ran out and the row was cleaned up. created_at = success time.
    const { rows } = await this.pool.query<GenerationRow>(
      `UPDATE generations
          SET status = 'succeeded', result = $2, created_at = now(), lease_expires_at = NULL
        WHERE id = $1 AND status = 'pending'
        ${RETURNING}`,
      [id, result],
    );
    return rows[0] ? toGeneration(rows[0]) : null;
  }

  async release(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM generations WHERE id = $1 AND status = 'pending'`, [id]);
  }

  /** Walks generations_history_idx from the cursor and stops after `limit` rows: no sort. */
  async listByUser(userId: string, limit: number, cursor?: Cursor): Promise<Generation[]> {
    if (cursor === undefined) {
      const { rows } = await this.pool.query<GenerationRow>(
        `SELECT id, prompt, result, cached, created_at FROM generations
          WHERE user_id = $1 AND status = 'succeeded'
          ORDER BY created_at DESC, id DESC
          LIMIT $2`,
        [userId, limit],
      );
      return rows.map(toGeneration);
    }
    // The row comparison matches the index order, so it is the scan's start point.
    // ISO string with ms, not a Date: exact against timestamptz(3), independent of the process time zone.
    const { rows } = await this.pool.query<GenerationRow>(
      `SELECT id, prompt, result, cached, created_at FROM generations
        WHERE user_id = $1 AND status = 'succeeded'
          AND (created_at, id) < ($2::timestamptz, $3::uuid)
        ORDER BY created_at DESC, id DESC
        LIMIT $4`,
      [userId, cursor.createdAt.toISOString(), cursor.id, limit],
    );
    return rows.map(toGeneration);
  }
}
