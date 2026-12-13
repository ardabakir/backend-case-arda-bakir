import { decodeCursor, encodeCursor } from '../domain/cursor.js';
import { AppError } from '../domain/errors.js';
import type { Generation } from '../domain/generation.js';
import { parseLimit } from '../domain/limit.js';
import { cacheKey, normalizePrompt, validatePrompt } from '../domain/prompt.js';
import { ProviderTimeoutError } from '../provider/with-timeout.js';
import type { AiProvider } from '../provider/types.js';
import type { GenerationRepository, Logger, ResultCache } from './ports.js';

export interface GenerationServiceDeps {
  repo: GenerationRepository;
  cache: ResultCache;
  /** Already wrapped with withTimeout. */
  provider: AiProvider;
  promptMaxChars: number;
  historyDefaultLimit: number;
  historyMaxLimit: number;
  log: Logger;
}

/** Raw query values as received: string, array or absent. */
export interface HistoryQuery {
  limit?: unknown;
  cursor?: unknown;
}

export interface HistoryPage {
  items: Generation[];
  /** null on the last page. */
  nextCursor: string | null;
}

export class GenerationService {
  constructor(private readonly deps: GenerationServiceDeps) {}

  async create(userId: string, rawPrompt: string): Promise<Generation> {
    const { repo, cache, provider, log } = this.deps;

    const prompt = validatePrompt(rawPrompt, this.deps.promptMaxChars);
    const normalized = normalizePrompt(prompt);
    const key = cacheKey(normalized);
    const input = { userId, prompt, promptNormalized: normalized };

    // Shared cache: a hit costs no quota, even for a user who has none left.
    const hit = await cache.get(key);
    if (hit !== null) return repo.insertCached({ ...input, result: hit });

    const reservation = await repo.reserve(input);
    if (reservation.kind === 'quota_exceeded') throw new AppError('quota_exceeded');

    let result: string;
    try {
      result = await provider.generate(normalized);
    } catch (err) {
      // A failed call doesn't count toward the quota.
      await this.release(reservation.id);
      // 504 only when our own deadline fired; any other failure is 502.
      if (err instanceof ProviderTimeoutError) throw new AppError('provider_timeout', { cause: err });
      throw new AppError('provider_error', { cause: err });
    }

    const saved = await repo.finalize(reservation.id, result);
    // Cached even if the reservation expired; awaited so the next request sees it.
    await cache.set(key, result);
    if (saved === null) {
      // The lease ran out and another request cleaned up our row.
      log.warn({ userId, reservationId: reservation.id }, 'reservation expired before the provider answered');
      throw new AppError('reservation_expired');
    }
    return saved;
  }

  /** One page of history, newest first. */
  async list(userId: string, query: HistoryQuery): Promise<HistoryPage> {
    const limit = parseLimit(query.limit, this.deps.historyDefaultLimit, this.deps.historyMaxLimit);
    const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

    // One extra row tells us whether another page exists, without a count query.
    const rows = await this.deps.repo.listByUser(userId, limit + 1, cursor);
    if (rows.length <= limit) return { items: rows, nextCursor: null };
    const items = rows.slice(0, limit);
    const last = items[items.length - 1]!;
    return { items, nextCursor: encodeCursor({ createdAt: last.createdAt, id: last.id }) };
  }

  /** If the release fails, the lease frees the slot later; the client still gets its 502/504. */
  private async release(id: string): Promise<void> {
    try {
      await this.deps.repo.release(id);
    } catch (err) {
      this.deps.log.error({ err, reservationId: id }, 'releasing a reservation failed; the lease will free it');
    }
  }
}
