# Plan: AppNation Backend Case

Status: **M0–M5 done; final code review and security review done, fixes applied and committed (2026-12-13). Remaining: my final check, then the delivery zip.**
Deadline: send on **Sun 2026-12-13, evening**.

Related docs: the case brief (`case-study.pdf`, the company's document, not included in the delivery zip) · [DECISIONS.md](DECISIONS.md) · [DESIGN-REVIEW.md](DESIGN-REVIEW.md) (round 1, cited as **DR1-xx**) · [DESIGN-REVIEW-2.md](DESIGN-REVIEW-2.md) (round 2, cited as **R2-xx**) · [LATER.md](LATER.md) (optional work, the first to drop) · [EXPLAIN.md](EXPLAIN.md) (history query plans) · [VERIFICATION.md](VERIFICATION.md) (the brief's verification flow, run by hand)

Milestones are **M0–M5**. Review findings always carry their prefix (DR1-M1, R2-M1), so the IDs never clash.

---

## 1. Goal

A Node 24 + TypeScript HTTP service with these endpoints:

- `POST /v1/generations`: generate text through a fake AI provider. It enforces a **5 per UTC day** quota per user and uses a **shared 10-minute Redis cache**.
- `GET /v1/generations`: the user's history, newest first, with **keyset (cursor) pagination**.

It runs with `docker compose up` (API, PostgreSQL 17, Redis 7), has unit tests plus the two required tests against a real database and Redis, and is **stateless, so it can run as many instances** (section 11).

What the reviewers grade: a correct data model, correct behaviour under concurrent requests, and testable code. Extra features earn nothing.

---

## 2. Request flow

Every error response has the same shape: `{ "error": "<code>" }` (DR1-M8). The codes are `unauthorized`, `invalid_user_id`, `invalid_body`, `invalid_prompt`, `invalid_limit`, `invalid_cursor`, `payload_too_large`, `unsupported_media_type`, `not_found`, `quota_exceeded`, `provider_error`, `provider_timeout`, `reservation_expired`, `service_busy` and `internal_error` (R2-L6).

The X-User-Id check runs in Fastify's **`onRequest` hook**, the first hook, before the body is parsed. A request with no user ID and a broken body therefore gets 401, not 400 (R2-L2).

### POST /v1/generations

```
 1. [onRequest] X-User-Id missing / empty / whitespace -> 401 unauthorized
                X-User-Id longer than USER_ID_MAX_LENGTH
                or sent more than once (security S-4)    -> 400 invalid_user_id
 2. body over BODY_LIMIT_BYTES                       -> 413 payload_too_large
    Content-Type not JSON and not text/plain         -> 415 unsupported_media_type
    body not valid JSON, has __proto__, or prompt
    is not a string (no type conversion, DR1-H1)     -> 400 invalid_body
    trim(prompt) empty, longer than PROMPT_MAX_CHARS,
    or contains unsafe characters (section 10)       -> 400 invalid_prompt
    (no provider call, no quota change)
 3. normalized = NFC, trim, lowercase, collapse runs of whitespace to one space
 4. Redis GET gen:v1:<sha256(normalized)>
      hit  -> insert a history row (cached=true, status='succeeded')
                                                     -> 201 cached:true   (no quota, no provider)
      miss / Redis error / Redis timeout -> continue (fail-open)
 5. Reserve a quota slot in Postgres                 (section 4)
      none left                                      -> 429 quota_exceeded
      per-user lock wait timed out (55P03), or no
      free pool connection in time                   -> 503 service_busy
 6. provider.generate(normalized, signal) through withTimeout(PROVIDER_TIMEOUT_MS)
      success -> a. UPDATE the row to succeeded (only if it is still pending, DR1-M1)
                    no row came back                 -> cache the result anyway, 503 reservation_expired
                 b. await the Redis SET with EX CACHE_TTL_SECONDS (errors logged, never thrown) (DR1-H3)
                 c.                                  -> 201 cached:false
      our timeout fired      -> abort, DELETE the row  -> 504 provider_timeout   (DR1-M7)
      any other provider err -> DELETE the row         -> 502 provider_error
```

- The cache is **shared across all users**. A hit can come from any user's earlier prompt, and a user who has used up their quota still gets it. The response's `prompt` is always the requesting user's own trimmed prompt.
- Two requests with the same uncached prompt at the same time both miss the cache and are each handled normally. Merging them into one provider call is in LATER.md.
- Fastify 5 parses `text/plain` bodies too. Such a body has no `prompt` field, so it gets 400 `invalid_body`. 415 is only for other content types (R2-L2).

### GET /v1/generations?limit=&cursor=

```
1. [onRequest] X-User-Id rules as above
2. limit: default HISTORY_DEFAULT_LIMIT (20). Not an integer, < 1, or > HISTORY_MAX_LIMIT (100) -> 400 invalid_limit
3. cursor: strict decode (base64url → JSON → valid ISO timestamp + valid UUID), else -> 400 invalid_cursor  (DR1-L1)
4. SELECT id, prompt, result, cached, created_at FROM generations
   WHERE user_id = $1 AND status = 'succeeded'           -- literal, so the partial index is used (DR1-M3)
     AND (created_at, id) < ($2, $3)                     -- only when a cursor is given
   ORDER BY created_at DESC, id DESC LIMIT $4            -- $4 = limit + 1
5. Return the first `limit` rows. If an extra row came back, nextCursor = the cursor for the last returned row, otherwise null.
```

---

## 3. Data model (PostgreSQL 17)

One table holds both history and quota usage.

```sql
CREATE TABLE generations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           text        NOT NULL CHECK (user_id <> ''),  -- max length checked in the app (configurable)
  prompt            text        NOT NULL,          -- trimmed original, returned to the client
  prompt_normalized text        NOT NULL,
  result            text,                          -- NULL while pending
  cached            boolean     NOT NULL,
  status            text        NOT NULL CHECK (status IN ('pending','succeeded')),
  quota_day         date        NOT NULL DEFAULT ((now() AT TIME ZONE 'UTC')::date),
                                                   -- UTC day charged; informational only for cached rows (R2-L1)
  lease_expires_at  timestamptz,                   -- only set for pending rows
  created_at        timestamptz(3) NOT NULL DEFAULT now(),
  CHECK (status = 'pending' OR result IS NOT NULL)
);

-- history: equality on user_id, then an ordered scan with no sort step
CREATE INDEX generations_history_idx
  ON generations (user_id, created_at DESC, id DESC) WHERE status = 'succeeded';

-- quota count: only non-cached rows of one user on one day (at most DAILY_QUOTA rows)
CREATE INDEX generations_quota_idx
  ON generations (user_id, quota_day) WHERE cached = false;

-- cleanup of dead reservations: only the few pending rows (R2-M2)
CREATE INDEX generations_pending_idx
  ON generations (user_id) WHERE status = 'pending';
```

Notes:
- `timestamptz(3)` rounds timestamps to milliseconds, which matches a JS `Date` exactly, so cursors round-trip exactly.
- `(created_at, id)` together is unique, so rows that share a `createdAt` are never lost or repeated.
- Queries must use the partial-index predicates **as literals** (`status = 'succeeded'`, `status = 'pending'`, `cached = false`), never as `$n`. Otherwise Postgres can't match a reusable plan to the partial index (DR1-M3). Each such query gets a code comment saying so.

---

## 4. Quota under concurrency (option B, decided)

The reservation is the generation row itself, inserted as `pending`. All values come from config and are passed as parameters.

```sql
BEGIN;
SELECT set_config('lock_timeout', $1, true);                 -- $1 = '2000ms'; true = this transaction only (R2-M1)
SELECT pg_advisory_xact_lock(hashtextextended($2, 0));       -- $2 = user_id; one reserver per user, across ALL instances
DELETE FROM generations                                       -- clear dead reservations (uses the pending index, R2-M2)
 WHERE user_id = $2 AND status = 'pending' AND lease_expires_at < now();
SELECT count(*)::int AS used FROM generations                 -- ::int, because pg returns bigint as a string (R2-L9)
 WHERE user_id = $2 AND cached = false
   AND quota_day = (now() AT TIME ZONE 'UTC')::date;          -- "today" from the DB clock (DR1-M4)
-- used >= DAILY_QUOTA  -> ROLLBACK -> 429
INSERT INTO generations (user_id, prompt, prompt_normalized, cached, status, lease_expires_at)
VALUES ($2, $3, $4, false, 'pending', now() + make_interval(secs => $5))
RETURNING id;                                                 -- quota_day comes from the column default
COMMIT;
```

- A lock wait over the timeout fails with SQLSTATE **55P03** → 503 `service_busy`.
- **Success:** `UPDATE generations SET status='succeeded', result=$r, created_at=now(), lease_expires_at=NULL WHERE id=$id AND status='pending' RETURNING ...`. If no row comes back, the reservation expired while we were working: return 503 `reservation_expired`, still cache the result, and log it (DR1-M1).
- **502 or 504:** `DELETE FROM generations WHERE id=$id AND status='pending'`.

Why this is correct:
- The advisory lock lives **in Postgres**, per session. It serializes reservations for one user whether the concurrent requests come through one instance's pool or through ten instances.
- The lock is held for about a millisecond and never during the provider call.
- A crash leaves a `pending` row, and that user's next reservation deletes it once the lease has run out. **No slot is lost for the day.**
- There's a single source of truth: quota used = rows in the table.
- The startup check requires `RESERVATION_LEASE_SECONDS × 1000 ≥ QUOTA_LOCK_TIMEOUT_MS + DB_CONNECTION_TIMEOUT_MS + PROVIDER_TIMEOUT_MS + 5000`: the lease clock starts before the lock wait, and the finalize may wait for a pool connection (final review F-3). With the defaults that is 12 s, under the 30 s lease.
- Edge case for the interview: a request reserved at 23:59:59.9 and finished at 00:00:00.2 is charged to day D but shows a D+1 `createdAt`. That's correct, because the quota is charged when the slot is reserved.

Rejected:
- **A counter row:** a crash loses the slot for the day.
- **A Redis counter:** it must survive restarts, and Redis may be down.
- **Calling the provider before checking the quota:** this breaks a brief rule.
- **SERIALIZABLE isolation with retries:** harder to test and explain.

---

## 5. Cache (Redis 7)

- Key: `gen:v1:<sha256(normalized)>`. Value: `{ "result": "..." }`, `SET ... EX CACHE_TTL_SECONDS`. Only successful results are stored.
- **The ioredis client fails fast (DR1-H2):** `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`, `commandTimeout: REDIS_COMMAND_TIMEOUT_MS`. It reconnects in the background. Any error or timeout is a cache miss (on read) or a logged skip (on write). Nothing is queued in memory.
- **The client is created with `lazyConnect: true`, and startup awaits `redis.connect()`** (R2-M4). If Redis is down at startup, the service logs it and starts anyway (fail-open). Test helpers await the same connection, so test (b) can't race.
- `redis.on('error', …)` logs connection errors (R2-M3).
- If Redis is down, every instance keeps working, just without the cache. The quota is unaffected.

---

## 6. Fake AI provider

```ts
interface AiProvider { generate(prompt: string, signal?: AbortSignal): Promise<string> }
```
- `FakeAiProvider` takes its timings in its constructor: `{ delayMs: 300, slowMs: 2000, hangMs: 30000 }`. These are constants in the app, and tests pass small values (R2-M5).
  - Default: waits `delayMs`, then returns `Sonuç: <normalized>`.
  - `slow…`: waits `slowMs` · `error…`: waits, then throws · `timeout…`: waits `hangMs`.
  - It waits with an abortable `setTimeout` from `node:timers/promises`, so it never blocks the event loop and stops as soon as the request is aborted.
- `withTimeout(provider, ms)` uses `AbortSignal.timeout(ms)` and races it against the provider's promise. A provider that ignores the signal still times out on schedule. **504 only if our signal fired; any other failure → 502** (DR1-M7).
- **No fake timers.** Vitest's fake timers don't control `timers/promises` or `AbortSignal.timeout` (verified, R2-M5). Tests use real time with tiny values instead (`delayMs: 5`, `timeoutMs: 20`), so each test takes milliseconds.
- `ControllableProvider` for tests: counts calls, lets the test resolve or reject each call, and has `waitForCalls(n)`, so a test can wait until 5 calls are in flight before resolving them (R2-L7).

---

## 7. Architecture and testing

A layered design with the repository pattern, wired by plain constructor injection (no DI framework).

```
src/
  domain/     normalize, validatePrompt, cursor encode/decode, error types   (pure, no I/O)
  service/    GenerationService: the whole POST and GET flow, depends ONLY on interfaces
  repo/       PgGenerationRepository: all SQL lives here
  cache/      RedisResultCache
  provider/   FakeAiProvider, withTimeout
  http/       Fastify routes, onRequest auth hook, error handler
  config.ts   app.ts (buildApp wires everything)   server.ts (startup + shutdown)
test/
  unit/  integration/  helpers/
```

The service depends on three interfaces:

```ts
interface GenerationRepository {
  insertCached(input): Promise<Generation>
  reserve(input): Promise<{ kind: 'reserved'; id: string } | { kind: 'quota_exceeded' }>
  finalize(id: string, result: string): Promise<Generation | null>   // null = reservation expired
  release(id: string): Promise<void>
  listByUser(userId: string, limit: number, cursor?: Cursor): Promise<Generation[]>
}
interface ResultCache { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void> }  // never throws
interface AiProvider  { generate(prompt: string, signal?: AbortSignal): Promise<string> }
```

### Test layers

| Layer | What it tests | Real DB/Redis? |
|---|---|---|
| **Pure unit** | normalize/validate (Unicode, NUL, length), cursor codec, config checks, `withTimeout`, fake provider | no |
| **Service unit** | every branch of the flow, with in-memory fakes of the three interfaces:<br>• cache hit → no reserve and no provider call<br>• 429 → provider never called<br>• error → release and 502<br>• timeout → release and 504<br>• the finalize → cache set → respond order<br>• `reservation_expired`<br>• cache failure → treated as a miss | no |
| **Repository integration** | the SQL: lock, count, lease cleanup, finalize and release, keyset paging with tied timestamps | **yes** |
| **HTTP integration** | required tests (a) and (b), the multi-instance test, `{"prompt":123}` → 400, 401 before 400 | **yes** |

Unit tests with fake repositories can't prove the quota is correct under concurrency. That guarantee lives in the SQL, so it's tested against a real database, which the brief requires anyway. The in-memory fakes live only under `test/` and are never part of the running service.

### Test isolation and setup (R2-H1, R2-M6)
- **No per-test wipes.** Every test uses a unique user ID **and** unique prompts (a random suffix, e.g. `merhaba-<uuid>` and `MERHABA-<uuid>`), and counts rows `WHERE user_id = <its own user>`. Test files can then run in parallel safely.
- Vitest's `globalSetup`, run once before all tests: run the migrations against `TEST_DATABASE_URL` (node-pg-migrate's programmatic API), `TRUNCATE` the table, and `FLUSHDB` on `TEST_REDIS_URL` (Redis DB 1).
- Tests run on the host (`npm test`) against the compose Postgres and Redis through published ports. The test database `app_test` is created by a Postgres init script.

---

## 8. Tech stack

| Concern | Choice | Notes |
|---|---|---|
| Runtime | Node 24 LTS | |
| Database | PostgreSQL 17, `pg` (node-postgres) with handwritten SQL | `Pool` with `max: DB_POOL_MAX`, `connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS`, and **`pool.on('error', log)`, so a dropped idle connection can't crash the process** (R2-M3) |
| Cache | Redis 7, `ioredis` | section 5 |
| HTTP framework | Fastify 5 | `ajv.customOptions.coerceTypes: false` (DR1-H1); `bodyLimit`; one error handler; auth in `onRequest` |
| Migrations | `node-pg-migrate`, SQL files | the app DB via a one-off `migrate` compose service; the test DB via Vitest `globalSetup` |
| Seed | `db/seed.sql` (`generate_series`), run with `docker compose exec postgres psql -f` | plain SQL, no Node needed (R2-M6) |
| Tests | Vitest | section 7 |
| Container | multi-stage `node:24-alpine`, non-root, `CMD ["node","dist/server.js"]` | node runs as PID 1 and receives SIGTERM directly (R2-L5) |

Node conventions followed: one pool per process; every value parameterized (`$1`, never string concatenation), with only the partial-index predicates as fixed literals; `async`/`await` everywhere and nothing that blocks the event loop; config read once at startup and passed in.

---

## 9. Configuration

Every limit from the brief, plus the operational knobs tests need, is an environment variable with a default. One `config.ts` validates them at startup and exits with a clear message on a bad value. Everything else is a code constant (R2 over-engineering).

| Variable | Default | Used for |
|---|---|---|
| `DAILY_QUOTA` | 5 | generations per user per UTC day |
| `PROMPT_MAX_CHARS` | 2000 | prompt length after trimming (in code points) |
| `HISTORY_DEFAULT_LIMIT` | 20 | `limit` when not given |
| `HISTORY_MAX_LIMIT` | 100 | largest allowed `limit` |
| `CACHE_TTL_SECONDS` | 600 | Redis cache TTL |
| `PROVIDER_TIMEOUT_MS` | 3000 | provider call timeout → 504 |
| `RESERVATION_LEASE_SECONDS` | 30 | when a pending reservation counts as dead |
| `QUOTA_LOCK_TIMEOUT_MS` | 2000 | longest wait for the per-user lock → 503 |
| `BODY_LIMIT_BYTES` | 32768 | request body size limit → 413 (R2-L3) |
| `USER_ID_MAX_LENGTH` | 255 | X-User-Id length limit |
| `REDIS_COMMAND_TIMEOUT_MS` | 200 | after this long a Redis call counts as a miss |
| `DB_POOL_MAX` | **5** | connections per instance: 10 instances × 5 = 50, well under Postgres's ~97 usable (R2-M7) |
| `DB_CONNECTION_TIMEOUT_MS` | 2000 | longest wait for a pool connection → 503 |
| `PORT`, `DATABASE_URL`, `REDIS_URL`, `LOG_LEVEL` | 3000, …, …, info | infrastructure |
| `TEST_DATABASE_URL`, `TEST_REDIS_URL` | local compose ports, `app_test`, Redis DB 1 | tests only (R2-M6) |

Startup checks: every number is a positive integer, `HISTORY_DEFAULT_LIMIT` ≤ `HISTORY_MAX_LIMIT`, the lease rule in section 4, and the covered request time (`QUOTA_LOCK_TIMEOUT_MS + DB_CONNECTION_TIMEOUT_MS + PROVIDER_TIMEOUT_MS`, 7 s by default; not the pool wait before reserving or the Redis calls) below the 9 s shutdown timeout (section 11; final review F-3).
On the body limit: 32 KB fits the longest valid prompt even if every character is sent as a 12-byte JSON escape. Leading and trailing whitespace is trimmed after the limit applies, so a body over 32 KB gets 413 even if the trimmed prompt would be valid. This goes in the README's known gaps (R2-L3).

---

## 10. Input safety

| Risk | Handling |
|---|---|
| SQL injection | every value uses `$n` parameters, never built strings |
| Redis key injection or huge keys | the key is a SHA-256 hash of the normalized prompt: fixed length, no user text |
| Type confusion (`{"prompt": 123}`) | Fastify's type conversion is off → 400 |
| Huge bodies | `BODY_LIMIT_BYTES` → 413 |
| Malicious JSON (`__proto__`) | Fastify **rejects** such a body with 400 (verified, R2-L8) → `invalid_body` |
| NUL character (`\u0000`) | Postgres `text` can't store it → rejected with 400 |
| Broken Unicode (a lone surrogate) | rejected with 400 using `String.prototype.isWellFormed()` |
| The same letter written two ways | NFC normalization first, so both forms give the same cache key and length |
| Emoji counting as 2 characters | length counted in code points (`[...s].length`) |
| Turkish `İ`/`I` | plain `toLowerCase()`, so `TIMEOUT` → `timeout` |
| Unusual whitespace (tabs, NBSP, newlines) | collapsed by `\s+` during normalization; the stored original keeps them |
| Long or strange X-User-Id | over `USER_ID_MAX_LENGTH` → 400; sent twice (Node would join it as `a, b`) → 400; Node already rejects control characters in headers |
| NFC is quadratic on long runs of combining marks (security S-1) | more than 4 × `PROMPT_MAX_CHARS` code points → 400 before NFC runs; such a prompt can never be ≤ `PROMPT_MAX_CHARS` after NFC, so the length rule is unchanged |
| Slow or stalled request bodies (security S-3) | Fastify `requestTimeout` 30 s (and Node's `headersTimeout` 30 s) → 408 and close |
| A Redis that hangs with the socket open (final review F-1) | ioredis `socketTimeout` 1 s drops the connection, so timed-out commands don't pile up in memory |

---

## 11. Horizontal scaling

**In scope** (the brief's "10 instances" question, and its rule that quota and cache data must not live in process memory):

| Concern | How the design handles it |
|---|---|
| **No per-instance state** | quota and history are in Postgres, the cache is in Redis. No in-memory maps, sessions or sticky routing. |
| **Quota across instances** | the advisory lock and the count happen in Postgres, per session, so it makes no difference whether the 10 concurrent requests share one instance or are spread over ten |
| **"Today"** | taken from the DB clock, so instance clocks can't disagree near midnight |
| **Cache** | shared Redis, so a result cached by instance A is a hit on instance B |
| **DB connection budget** | 10 instances × `DB_POOL_MAX` 5 = 50 connections, below Postgres's default ~97 usable |
| **Migrations** | a one-off `migrate` service; API containers wait for it (`service_completed_successfully`), so instances never race to migrate |
| **Graceful shutdown** | on SIGTERM: `app.close()` stops accepting new requests and waits for in-flight ones, then the DB pool and Redis close. Compose's `stop_grace_period: 10s` covers the usual worst case: about 2 s lock + 3 s provider + 2 s pool wait for the finalize, which the startup check keeps under the 9 s shutdown timeout. The pool wait before reserving and the Redis calls aren't in that sum, so under a saturated pool a request can still be cut off (security re-review RR-2). Its pending reservation, like a killed instance's, expires through the lease. |
| **A dropped DB connection** | the pool's error listener (R2-M3) means a DB restart or failover can't crash every instance at once |
| **Health** | `GET /health`: the process responds, with no dependency checks |
| **Proof** | a multi-instance test: two `buildApp` instances with separate pools on the same DB, 10 concurrent requests split between them → 5 × 201, 5 × 429. Strictly, test (a) already covers this, because each request already holds its own DB session. Review 2 noted this; we keep the test because it's cheap and shows the scaling claim directly. |

**Interview notes only, not built** (the brief puts cloud deployment out of scope):
- Behind an AWS ALB: Fastify's default keep-alive (72 s) already exceeds the ALB's 60 s idle timeout, so no extra setting is needed (R2-L4).
- The ALB health check should use `/health`, not a DB-dependent check. Otherwise a short DB outage makes the autoscaling group replace every healthy instance (R2-M8).
- With an autoscaling group, the instance is deregistered from the ALB and drained *before* SIGTERM arrives (R2-L5).
- Past about 15–20 instances: RDS Proxy or PgBouncer. Our locks and `set_config(..., true)` are transaction-scoped, so they work with PgBouncer's transaction pooling.
- Request tracing (`X-Amzn-Trace-Id`), `trustProxy: 1`, and WAF rate limiting would be added at deployment time.

---

## 12. Milestones and tasks

Each milestone ends with a code review (run in the background) before the next one starts. "Done when" is the acceptance check.

### M0: Scaffold (about 1.5 h)
- [x] Node 24 (v24.24.0) installed locally, for running the tests on the host
- [x] `package.json`, `tsconfig` (strict), Vitest, npm scripts (`dev`, `build`, `start`, `migrate`, `test`, `test:unit`)
- [x] `Dockerfile` (multi-stage, `node:24-alpine`, non-root, `CMD ["node","dist/server.js"]`)
- [x] `docker-compose.yml`: `postgres` (init script creates `app_test`, port published), `redis` (port published), one-off `migrate`, `api` (`depends_on` conditions, `stop_grace_period: 10s`); healthchecks
- [x] `config.ts`: every variable in section 9, with defaults and startup checks, plus unit tests
- [x] `buildApp(deps)`: Fastify with `coerceTypes: false`, body limit, error handler covering every code in section 2, `GET /health`
- [x] `server.ts`: pg pool with an error listener; Redis with `lazyConnect` + awaited connect (fail-open) + error listener; graceful shutdown on SIGTERM and SIGINT

**Done when:** `docker compose up` starts everything; `/health` returns 200; `docker compose restart postgres` doesn't kill the API; `docker compose stop api` logs a clean shutdown.

### M1: Schema, migrations, seed (about 1 h)
- [x] Migration `001_generations.sql` (section 3, three indexes)
- [x] `db/seed.sql`: 100,000 `succeeded` rows for one user via `generate_series`, including rows that share a `created_at`, then `ANALYZE`
- [x] Vitest `globalSetup`: migrate `app_test`, truncate, flush Redis DB 1

**Done when:** a fresh `docker compose up` creates the schema through `migrate`; the seed loads 100k rows in a few seconds; `npm test` with an empty test suite migrates `app_test`.

### M2: Provider (about 45 min)
- [x] `AiProvider`, `FakeAiProvider` (timings passed in), `withTimeout`
- [x] `ControllableProvider` with `waitForCalls(n)`
- [x] Unit tests with tiny real timings: the normal, slow and error cases; timeout → aborted and recognised as a timeout; a provider that ignores the signal still times out

**Done when:** the unit tests pass in under a second in total.

### M3: POST /v1/generations, quota and cache (about 4 h, **the core**)
- [x] `domain/`: normalize and validatePrompt (section 10) + unit tests
- [x] `RedisResultCache` (fail-fast, never throws)
- [x] `PgGenerationRepository`: `insertCached`, `reserve` (section 4), `finalize`, `release` + repository integration tests
- [x] `GenerationService.create` + service unit tests with in-memory fakes (every branch in the section 7 table)
- [x] HTTP route, `onRequest` auth, error mapping (55P03 and pool timeout → 503)
- [x] **Required test (a):** 10 concurrent different prompts → 5 × 201, 5 × 429, 5 rows for that user
- [x] **Required test (b):** `merhaba-<id>` then `MERHABA-<id>` → `cached:true`, provider called once, quota row count unchanged
- [x] Multi-instance test (section 11); `{"prompt":123}` → 400; no user ID + bad body → 401

**Done when:** all unit and integration tests pass against a real Postgres and Redis, and they also pass when run several times in a row. `docker compose restart postgres` while requests are running: the API survives and recovers, and requests during the restart get 503 `service_busy`, not 500 (review M0-5).

### M4: GET /v1/generations, history (about 1.5 h)
- [x] `listByUser` with literal predicates; `GenerationService.list`; cursor codec (strict); `limit` validation
- [x] Tests: page through rows that share a `created_at` with `limit=2` and get no duplicates or gaps; bad `limit` and bad cursor → 400

**Done when:** the tests pass, and EXPLAIN ANALYZE on the seed shows an Index Scan on `generations_history_idx` with no Sort, for the first page and a deep page.

### M5: Delivery (about 1.5 h)
- [x] Run the brief's verification flow by hand (curl, `xargs -P 10`), a new user for each step; results in [VERIFICATION.md](VERIFICATION.md)
- [x] README (≤ 250 words, counted as in DECISIONS #52): setup and test steps, versions, time spent and known gaps, quota explanation, index and EXPLAIN, one technical choice
- [x] The "10 instances, Redis down for one minute" answer in 3–5 bullets (sections 5 and 11 are the source)
- [x] The AI usage statement (DECISIONS #55)
- [x] What goes in the zip: a cleaned `docs/`; `docs/case-study.pdf` and `CLAUDE.md` excluded with `.gitattributes` `export-ignore` (DECISIONS #53)
- [ ] Packaging: build the `git archive` zip after my review

**Known gaps (for the README):**
- History paging: a generation whose finalize commits a few ms late can be skipped by a client already paging past its `createdAt`; it shows on a fresh first page and is never duplicated (DECISIONS #51, review M4-2). Production fix: order by a commit-time sequence or hold back a short "settle" window on the newest page.

**Done when:** every item in the brief's Delivery section is checked off.

Total is about 10.5 hours of build time.
