import type { Cursor } from '../domain/cursor.js';
import type { Generation } from '../domain/generation.js';

export interface NewGeneration {
  userId: string;
  /** The user's trimmed prompt, returned to the client. */
  prompt: string;
  promptNormalized: string;
}

export type ReserveResult = { kind: 'reserved'; id: string } | { kind: 'quota_exceeded' };

export interface GenerationRepository {
  /** Saves a cache hit as a history row that doesn't count toward the quota. */
  insertCached(input: NewGeneration & { result: string }): Promise<Generation>;
  /** Takes one quota slot by inserting a pending row. */
  reserve(input: NewGeneration): Promise<ReserveResult>;
  /** Marks a pending row succeeded. null = the reservation expired and was cleaned up. */
  finalize(id: string, result: string): Promise<Generation | null>;
  release(id: string): Promise<void>;
  /** Succeeded rows, newest first (created_at DESC, id DESC), strictly after `cursor`. */
  listByUser(userId: string, limit: number, cursor?: Cursor): Promise<Generation[]>;
}

/** Result cache keyed by cacheKey(). Never throws: a failure is a miss or a skipped write. */
export interface ResultCache {
  get(key: string): Promise<string | null>;
  set(key: string, result: string): Promise<void>;
}

export interface Logger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}
