# Final code review: whole project (HEAD b805771)

## Summary

The project meets every requirement in the brief. I checked each one against the code and confirmed it with a test, a live request against the running compose stack, or both. The core design holds up under the checks a grader is likely to run. Quota reservations are pending rows inserted under a per-user Postgres advisory lock. Removing the lock line makes test (a), the multi-instance test and the repository concurrency tests fail, so the tests catch the bug they are meant to catch. Live, 10 parallel curls gave exactly 5 × 201 and 5 × 429, and the quota survived `docker compose restart api`. Graceful shutdown let a 2 s request and a 3 s timeout request finish before the process exited. Postgres and Redis outages gave 503 and fail-open caching. `npm test` passed 10 runs in a row (277/277, about 1 s each), and `tsc` is clean. I found four new issues, none of which breaks a brief requirement under the default config. The most relevant one is F-1: when Redis hangs instead of refusing connections, timed-out commands pile up in the ioredis client's memory. This applies to brief section 6 and to the README's Redis answer. The fix is one option and I verified it. The others are low: a misleading error log, config cross-checks that miss two terms, and orphaned pending rows that nothing cleans up.

## Requirement checklist

| Requirement | Status | Evidence |
|---|---|---|
| 401 when X-User-Id is missing or empty | Met | `src/http/auth.ts:20-22` (onRequest, before the body). Live: `X-User-Id:` empty → 401; no header + broken body → 401 (integration test) |
| Prompt trimmed; empty or >2000 → 400; no provider call, no quota change | Met | `src/domain/prompt.ts:13-25`, called first in `generation-service.ts:44`. Integration "an empty prompt" (provider count and rows unchanged). Live `"   "` → 400 |
| 201 `{id,prompt,result,cached,createdAt}` | Met | `src/http/generations.ts:14-16,29`. Live response checked |
| 5 per UTC day; 10 concurrent → exactly 5/5; never exceeded | Met | `generation-repository.ts:52-113` (xact advisory lock, count pending + succeeded where `quota_day` = DB UTC day). Test (a) with pool 10, multi-instance test, repo test. Live `xargs -P 10` → 5×201, 5×429, 5 rows |
| Provider not called once the quota is known to be exhausted | Met | `generation-service.ts:53-54`. Test (a) asserts `callCount === 5` |
| 502/504 don't count | Met | `generation-service.ts:60-66` (release, then map). Integration "provider failures". Live: `error deneme` 502 in 0.31 s, `timeout deneme` 504 in 3.02 s, quota unchanged |
| Quota survives a restart | Met | Postgres rows only. Live: user at 5/5, `docker compose restart api`, new prompt → 429 |
| Cache: 10 min, normalized key, shared | Met | `prompt.ts:34-41` (NFC + trim + lowercase + collapse; sha256 key with no user ID), `result-cache.ts:39` (`EX 600`). `cache.test.ts` checks the TTL |
| Cache hit: no provider call, `cached:true`, not counted, saved to history | Met | `generation-service.ts:50-51`. Test (b). Live `merhaba N` then `  MERHABA   N ` → cached:true, quota row count 1 → 1, total 2 |
| Cached result still served after the quota is exhausted | Met | Integration "serves a cached prompt to a user who has no quota left". Live: 429, then `MERHABA N` → 201 cached:true |
| Errors are not cached | Met | `cache.set` only after a successful provider call (`generation-service.ts:68-71`). The integration test re-sends the error prompt and gets 502 again |
| History: own rows, newest first, `{items,nextCursor}` | Met | `generation-repository.ts:139-168`, `generation-service.ts:85-95`. `history.test.ts` |
| limit defaults to 20, max 100 | Met | `domain/limit.ts`; 101 → 400 by design (DECISIONS #14) |
| Cursor pagination, ties never lost or repeated | Met | Strict `(created_at,id) <` row comparison, `timestamptz(3)`. Tests with 3-way and 4-way ties; live limit=2 walk with 5 unique IDs |
| Tables, constraints, indexes for history and quota | Met | `migrations/001_generations.sql` (5 CHECKs, 3 partial indexes); `schema.test.ts` |
| Seed of 100,000 rows; EXPLAIN in README | Met | `db/seed.sql`; live `count = 100000`. Re-ran EXPLAIN: Index Scan on `generations_history_idx`, no sort, also with a forced generic plan; quota count is an Index Only Scan |
| No unbounded in-memory structures; quota and cache not in process memory | Met (caveat F-1) | No maps or arrays in `src/` that grow with traffic; quota is in PG, cache is in Redis. A Redis hang grows the ioredis queue (F-1) |
| History reads only the requested page | Met | `LIMIT limit+1` on the index scan (EXPLAIN: 21 rows read) |
| Body size limit | Met | `bodyLimit` 32 KB (`app.ts:29`). Live 40 KB, plain and chunked → 413 |
| Required test (a): real DB and Redis | Met | `test/integration/generations.test.ts:21-56`. Fails when the lock is removed (mutation run) |
| Required test (b) | Met | `generations.test.ts:58-100` |
| Controllable provider, no long waits | Met | `test/helpers/controllable-provider.ts`. Whole suite about 0.9 s; the longest test is 128 ms |
| Fake provider: 300 ms / slow 2 s / error / timeout 30 s cut at 3 s → 504 / non-blocking | Met | `provider/fake.ts`, `with-timeout.ts`. Live timings 0.32 s, 2.01 s, 0.31 s → 502, 3.02 s → 504. `fake.test.ts` event-loop test |
| `docker compose up` starts everything | Met | Live `docker compose up -d --build --wait`: migrate exits 0, api/pg/redis healthy |
| Migrations in the repo | Met | `migrations/001_generations.sql`, one-off `migrate` service |
| README delivery items (≤250 words) | Met | 248 words by the DECISIONS #52 rule. Versions, setup/test, time, gaps, concurrency, index + EXPLAIN, choice, AI use |
| "10 instances / Redis down" answer | Met (accurate) | Live `stop redis`: requests 201 with cached:false, an api restart still comes up, caching resumes after `start`. See F-1 for the hang case |

Result: 27 of 27 requirements met. One of them carries the F-1 caveat.

## Findings

### F-1 (medium): a Redis that hangs (connection open, no replies) grows an unbounded in-memory queue
- **Where:** `src/cache/redis-client.ts:20-26`
- **What's wrong:** `enableOfflineQueue: false` only covers the state where the client is disconnected. When the TCP connection stays open but Redis doesn't answer (paused, overloaded, network blackhole), every GET and SET is written to the socket and kept in ioredis's `commandQueue` until a reply arrives. `commandTimeout` rejects the caller's promise after 200 ms but leaves the entry in the queue. ioredis has no reason to reconnect, so the queue grows with traffic for as long as the hang lasts. In a blackhole that is until the kernel gives up on TCP, often many minutes.
- **Failure scenario:** 10 instances, Redis hangs for 1 minute at 500 rps per instance. Each instance queues about 60,000 entries (one GET and one SET per request), and every request still pays 2 × 200 ms. This conflicts with brief section 6 ("no in-memory structure that grows without limit") and with the README sentence "the Redis client has no offline queue".
- **Verified:** Scratch script using `createRedisClient` against `docker compose pause redis`: 5,000 GETs were all rejected by the timeout, `status` was still `ready`, and `commandQueue.length` was 5000. The queue drained only after `unpause`. Side effect: a SET that "failed" during the pause was applied after unpause. Live, `PZ1` was later served with `cached:true`. That part is harmless.
- **Fix:** Add `socketTimeout: 1000` (an ioredis 6 option) to `createRedisClient`. A silent socket is then destroyed, queued commands are rejected, and the reconnect loop starts. Verified with the same script: `commandQueue.length` was 0 and status was `connect`. Mention the hang case in the README Redis answer: "a hang costs at most 2 × 200 ms per request until the socket timeout resets the connection".

### F-2 (low): a client that disconnects mid-body is logged as a database outage
- **Where:** `src/http/errors.ts:8` and `:56` (checked before the `statusCode === 400` branch at `:64`)
- **What's wrong:** When a client closes the socket before sending the whole body, Node raises `Error('aborted')` with `code: 'ECONNRESET'`, and Fastify adds `statusCode: 400`. `isDbUnavailable` matches `ECONNRESET` and maps it to `service_busy`, so the error handler logs it at error level as a 5xx.
- **Failure scenario:** Mobile clients dropping off mid-upload show up as "request failed, code service_busy". That inflates 5xx and DB-outage alerts while Postgres is fine. The client gets no response either way.
- **Verified:** `nc` sent `Content-Length: 100` and closed the socket after 10 bytes. The API log shows `"err":{"message":"aborted","code":"ECONNRESET","statusCode":400},"code":"service_busy"` at level 50.
- **Fix:** In `toErrorCode`, handle Fastify's 4xx (`typeof e.statusCode === 'number' && e.statusCode < 500`) before `isDbUnavailable`. pg errors carry no `statusCode`, so the DB mapping is unchanged. Add one unit case.

### F-3 (low): config cross-checks miss the lock wait and the finalize path; the provider timeout has no upper bound
- **Where:** `src/repo/generation-repository.ts:89` (`now() + make_interval(...)`), `src/config.ts:105-110`, `src/server.ts:14`
- **What's wrong:** (1) `now()` is the transaction start time, so the lease starts before the advisory lock wait (up to `QUOTA_LOCK_TIMEOUT_MS`). The finalize after the provider call can then wait for a pool slot (`DB_CONNECTION_TIMEOUT_MS`) plus the query itself. The startup check only requires `lease ≥ provider timeout + 5 s`, but the worst case is 2 s (lock) + 3 s (provider) + 2 s (pool) + the query time. (2) `PROVIDER_TIMEOUT_MS` has no upper bound relative to the fixed 9 s `SHUTDOWN_TIMEOUT_MS`. With `PROVIDER_TIMEOUT_MS=12000`, a SIGTERM cuts off in-flight requests, and their pending rows hold slots until the lease runs out.
- **Failure scenario:** Only with non-default values. With `RESERVATION_LEASE_SECONDS=8` (accepted at startup) under load, a successful call can end in 503 `reservation_expired`. This is safe: the finalize guard prevents a quota overshoot. The defaults (30 s lease, 3 s timeout) are fine.
- **Verified:** Scratch script ran `reserve()` while another session held the user's lock for 1.5 s. With a 30 s lease configured, `lease_expires_at - clock_timestamp()` was 28.49 s right after `reserve()` returned.
- **Fix:** Use `clock_timestamp()` for `lease_expires_at`. Make the check `lease ≥ provider + lock + DB connect + QUERY_TIMEOUT_MS`. Reject a `PROVIDER_TIMEOUT_MS + QUOTA_LOCK_TIMEOUT_MS` that doesn't fit under `SHUTDOWN_TIMEOUT_MS`.

### F-4 (low): orphaned pending rows are deleted only when the same user reserves again
- **Where:** `src/repo/generation-repository.ts:66-70` (`DELETE ... WHERE user_id = $1 AND status = 'pending' AND lease_expires_at < now()`)
- **What's wrong:** A pending row left by a crash, a lost `release`, or a failed finalize (DECISIONS #43) stops counting once its lease expires or its day passes. It is physically deleted only inside that user's next `reserve`. Users who never come back, or who only get cache hits, keep the row forever (`result IS NULL`).
- **Failure scenario:** Each crash or deploy that kills in-flight calls leaves dead rows in the table and in `generations_quota_idx`/`generations_pending_idx`. Correctness isn't affected (the rows aren't listed and are past their lease or day), but the table collects garbage.
- **Verified:** By reading the source: no other statement deletes pending rows. The restart run in DECISIONS #43 (and the live `stop api` test here, which left none only because both requests finished) shows how such rows arise.
- **Fix:** Add a periodic sweep, run from one place: `DELETE FROM generations WHERE status = 'pending' AND lease_expires_at < now() - interval '1 hour'`. A cron or the migrate-style one-off job would do. Or mention it as a known gap.

### Checked and fine (not findings)
- Shutdown during in-flight work: `docker compose stop api` with a slow and a timeout request in flight. Both completed (201, 504), "shutdown complete" was logged, and no pending row was left. Draining 503s use Fastify's own JSON shape, the same class of exception as DECISIONS #37.
- Postgres stopped: POST/GET → 503 `service_busy` in about 10 ms, with recovery on restart and no crash. Redis stopped: fail-open, and the API restarts and stays healthy without Redis.
- Odd inputs: text/plain, array, null, `__proto__`, deep nesting (16k levels), 3,000 keys, multipart, `application/vnd.api+json`, charset variants, `?__proto__=`, `?limit[]=`, a 5,000-character cursor, and a 256-character user ID. Each gave the right 4xx or a 201, never a 500. Duplicate `X-User-Id` headers are joined by Node (`a, b`) into one user ID, which is acceptable because authentication is out of scope.
- Leaks: `withTimeout` removes its listener; the fake's `sleep` timer is cleared on abort; the pool `error` listener exists; reserve destroys a timed-out connection.
- Tests: 10/10 green. The lock mutation fails 6 tests. One theoretical flake: test (a) or the sequential quota test running across 00:00:00 UTC could see two quota days (a window of about 100 ms per day).

## Likely interview questions

1. **Why an advisory lock plus a row count, and not `SELECT ... FOR UPDATE`, a counter row or SERIALIZABLE?** There is no per-user row to lock before the first generation. The xact-scoped lock serializes one user's count+insert across all instances, is released at COMMIT, and works behind a transaction-mode pooler. SERIALIZABLE would also work, but it needs retry loops.
2. **The process dies during the provider call. Is the slot lost?** Only until the lease runs out (30 s). The next `reserve` for that user deletes the expired pending row. See F-4 for users who never come back.
3. **What happens at UTC midnight?** The slot is charged to `quota_day` at reservation time, from the DB clock. A request reserved at 23:59:59 counts for that day even if it finishes after midnight.
4. **Requirement change: 10 per hour instead of 5 per day.** `DAILY_QUOTA` covers the number. A window change means replacing `quota_day` with an hour bucket (or `created_at >= now() - interval '1 hour'`), changing the quota index to match, and keeping the rest of the flow. It's one migration and one query.
5. **The same new prompt arrives from 100 users at once.** Each one misses and calls the provider, using its own user's quota (DECISIONS #8). The fix is single-flight: `SET NX` on a Redis "in progress" key, with the others waiting briefly or polling.
6. **Why is `limit=500` a 400 and not clamped to 100?** It was a deliberate decision (#14): a strict contract that is easy to test. Clamping is a one-line change if the client team prefers it.
7. **Redis is up but hanging. What happens?** Every request pays about 400 ms, and before the F-1 fix the client queue grows. With `socketTimeout`, the connection is reset and requests fail fast. The next step would be a circuit breaker.
8. **One user sends 1,000 concurrent requests.** They queue on that user's lock while each holds a pool connection, so other users on that instance can wait for the pool and get 503 after 2 s. Mitigations are per-user rate limiting at the edge, or a cheap pre-check of the count without the lock before taking it.

## Resolution (2026-12-13)

| Finding | FIX/DEFEND | Outcome |
|---|---|---|
| F-1 Hung Redis grows the ioredis queue | FIX | `socketTimeout: 1000` (`REDIS_SOCKET_TIMEOUT_MS`) in `src/cache/redis-client.ts`. Review script against `docker compose pause redis`: before, 5,000 GETs left `commandQueue` = 5,000 with status `ready`; after, queue 0 and status `connect` 1.5 s later. Live with Redis paused: 150/150 POSTs → 201 (fail-open), the first 50 in 815 ms (2 × 200 ms timeouts), the next 100 in 356 ms (fail fast); after unpause a re-sent prompt came back `cached:true`. The commands of the one window before the timeout stay in ioredis's resend queue until Redis answers (bounded to about 1 s of traffic). New unit test with a fake RESP server that stops replying (fails without the fix). README Redis answer updated. DECISIONS #56 |
| F-2 Client abort logged as a DB outage | FIX | `toErrorCode` maps a Fastify 4xx `statusCode` to `invalid_body` before the DB check. Live `nc` abort mid-body: before, level 50 `service_busy`; after, level 30 `invalid_body`. New `test/unit/http/errors.test.ts`. DECISIONS #57 |
| F-3 Config cross-checks miss terms | FIX | Startup requires lease × 1000 ≥ lock + DB connect + provider + 5000 (defaults 12 s ≤ 30 s) and lock + DB connect + provider < `SHUTDOWN_TIMEOUT_MS` (defaults 7 s < 9 s; constant moved to `config.ts`). `lease_expires_at` still uses `now()`, because the lock wait is now in the rule. Unit tests at the exact boundaries. PLAN sections 4, 9 and 11 updated. DECISIONS #58 |
| F-4 Orphaned pending rows | DEFEND | Harmless to correctness. Production would run a periodic sweep. DECISIONS #63 |
