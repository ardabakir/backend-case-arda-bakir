// In-memory fakes of the service's interfaces (PLAN.md section 7). Test-only:
// the running service never uses them, so their unbounded maps are fine here.
import { randomUUID } from 'node:crypto';
import type { Cursor } from '../../src/domain/cursor.js';
import type { Generation } from '../../src/domain/generation.js';
import type {
  GenerationRepository,
  Logger,
  NewGeneration,
  ReserveResult,
  ResultCache,
} from '../../src/service/ports.js';

/** Shared, ordered record of calls, so tests can check e.g. finalize -> cache.set. */
export type EventLog = string[];

interface Row extends NewGeneration {
  id: string;
  result: string | null;
  cached: boolean;
  status: 'pending' | 'succeeded';
  createdAt: Date;
}

export class FakeRepository implements GenerationRepository {
  readonly rows = new Map<string, Row>();
  /** Set to make finalize() behave as if the lease expired and the row was cleaned up. */
  expireBeforeFinalize = false;
  failRelease = false;
  failReserve = false;

  constructor(
    private readonly events: EventLog = [],
    private readonly dailyQuota = 5,
  ) {}

  async insertCached(input: NewGeneration & { result: string }): Promise<Generation> {
    this.events.push('repo.insertCached');
    const row: Row = { ...input, id: randomUUID(), cached: true, status: 'succeeded', createdAt: new Date() };
    this.rows.set(row.id, row);
    return toGeneration(row);
  }

  async reserve(input: NewGeneration): Promise<ReserveResult> {
    this.events.push('repo.reserve');
    if (this.failReserve) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const used = [...this.rows.values()].filter((r) => r.userId === input.userId && !r.cached).length;
    if (used >= this.dailyQuota) return { kind: 'quota_exceeded' };
    const row: Row = { ...input, id: randomUUID(), result: null, cached: false, status: 'pending', createdAt: new Date() };
    this.rows.set(row.id, row);
    return { kind: 'reserved', id: row.id };
  }

  async finalize(id: string, result: string): Promise<Generation | null> {
    this.events.push('repo.finalize');
    if (this.expireBeforeFinalize) this.rows.delete(id);
    const row = this.rows.get(id);
    if (!row || row.status !== 'pending') return null;
    Object.assign(row, { status: 'succeeded', result, createdAt: new Date() });
    return toGeneration(row);
  }

  async release(id: string): Promise<void> {
    this.events.push('repo.release');
    if (this.failRelease) throw new Error('db gone');
    if (this.rows.get(id)?.status === 'pending') this.rows.delete(id);
  }

  /** Same order and cursor rule as the SQL: (created_at, id) descending, strictly after the cursor. */
  async listByUser(userId: string, limit: number, cursor?: Cursor): Promise<Generation[]> {
    this.events.push('repo.listByUser');
    this.listCalls.push({ userId, limit, cursor });
    // Lowercase uuid strings compare like Postgres compares uuids (byte order).
    const older = (r: Row, c: Cursor) =>
      r.createdAt.getTime() < c.createdAt.getTime() || (r.createdAt.getTime() === c.createdAt.getTime() && r.id < c.id);
    return [...this.rows.values()]
      .filter((r) => r.userId === userId && r.status === 'succeeded' && (!cursor || older(r, cursor)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, limit)
      .map(toGeneration);
  }

  /** The arguments of every listByUser call, so tests can check the limit + 1. */
  readonly listCalls: { userId: string; limit: number; cursor: Cursor | undefined }[] = [];

  /** Puts a succeeded row in directly, with a chosen created_at (and id), for history tests. */
  addSucceeded(userId: string, createdAt: Date, id: string = randomUUID()): Generation {
    const row: Row = {
      userId,
      prompt: `p ${id}`,
      promptNormalized: `p ${id}`,
      id,
      result: `r ${id}`,
      cached: false,
      status: 'succeeded',
      createdAt,
    };
    this.rows.set(id, row);
    return toGeneration(row);
  }

  rowsFor(userId: string): Row[] {
    return [...this.rows.values()].filter((r) => r.userId === userId);
  }
}

function toGeneration(r: Row): Generation {
  return { id: r.id, prompt: r.prompt, result: r.result!, cached: r.cached, createdAt: r.createdAt };
}

export class FakeCache implements ResultCache {
  readonly entries = new Map<string, string>();
  /** Behaves like RedisResultCache with Redis down: every read misses, writes are dropped. */
  down = false;

  constructor(private readonly events: EventLog = []) {}

  async get(key: string): Promise<string | null> {
    this.events.push('cache.get');
    if (this.down) return null;
    return this.entries.get(key) ?? null;
  }

  /**
   * While set, set() doesn't finish until the test calls releaseSet(), so a
   * test can check that the caller really waits for the write (DR1-H3).
   */
  holdSet = false;
  private heldSets: (() => void)[] = [];

  async set(key: string, result: string): Promise<void> {
    this.events.push('cache.set');
    if (this.holdSet) await new Promise<void>((done) => this.heldSets.push(done));
    if (!this.down) this.entries.set(key, result);
    this.events.push('cache.set:done');
  }

  /** Lets every held set() finish. */
  releaseSet(): void {
    for (const done of this.heldSets.splice(0)) done();
  }
}

/** A logger that records what was logged. */
export class RecordingLogger implements Logger {
  readonly lines: { level: 'warn' | 'error'; msg: string; obj: object }[] = [];
  warn(obj: object, msg: string): void {
    this.lines.push({ level: 'warn', msg, obj });
  }
  error(obj: object, msg: string): void {
    this.lines.push({ level: 'error', msg, obj });
  }
}
