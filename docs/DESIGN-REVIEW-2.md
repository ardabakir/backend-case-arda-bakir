# Design review, round 2: PLAN.md

Date: 2026-12-12 · Round: 2 · Reviewer: Claude · Status: **H and M accepted, L applied as corrections, scaling trimmed (DECISIONS #26–31); folded into PLAN.md**

Scope: the revised PLAN.md (round 1 fixes folded in, plus section 10 on horizontal scaling), checked against the brief line by line. Round 1 findings (H1–H3, M1–M8, L1–L6) are not repeated unless they were applied incompletely.

Severity: **High** = breaks a brief requirement or correctness · **Medium** = a real bug under some conditions, or a likely interview question · **Low** = polish.
Each finding is marked **verified** (I ran it: Postgres 17.12, Redis 7, Node 24.24.0, Fastify 5, ioredis 5, pg 8, Vitest 5.1) or **reasoned**.

Note on IDs: in this file "M1…M8" in plain text mean round 1 findings; milestones are written "milestone M3".

---

## High

### R2-H1. TRUNCATE + FLUSHDB before each test makes the required tests flaky (verified)
**What's wrong:** PLAN milestone M3, test helpers: "`TRUNCATE` + `FLUSHDB` before each test, a unique user per test". Vitest runs test **files** in parallel by default (`fileParallelism` defaults to `true`, verified in Vitest 5.1's types). The plan already has several DB test files (required tests, the multi-instance test, the H1 test, the history test).
**Failure scenario:** the history test file's `beforeEach` runs `TRUNCATE generations` while test (a) is waiting for its 5 provider calls. Test (a) then counts 0–4 rows instead of 5 and fails. Or another file's `FLUSHDB` runs between `merhaba` and `MERHABA` in test (b), so the second request is a miss and returns `cached:false`. Both failures are intermittent and depend on timing, so I would likely see them for the first time on a reviewer's machine.
**Fix (pick one, both cheap):**
- Drop `TRUNCATE`/`FLUSHDB` from `beforeEach`. Give every test a unique user ID **and** a unique prompt suffix (for example `merhaba-<uuid>` / `MERHABA-<uuid>`), and count rows `WHERE user_id = $testUser`. Clean once in `globalSetup`. This is the more robust option.
- Or keep them and set `fileParallelism: false` in `vitest.config.ts`.

---

## Medium

### R2-M1. `SET LOCAL lock_timeout` can't take a bind parameter (verified)
**What's wrong:** section 4 writes `SET LOCAL lock_timeout = '<QUOTA_LOCK_TIMEOUT_MS>ms'`, while section 7 says "every query parameterized (`$1`, never string concatenation) except the partial-index literals". The two rules contradict each other: `SET` is a utility statement and accepts no `$n`. `PREPARE s(text) AS SET LOCAL lock_timeout = $1` gives `syntax error at or near "SET"`.
**Failure scenario:** following section 7 and writing `SET LOCAL lock_timeout = $1` fails on every reservation, so every uncached POST returns 500. Following section 4 instead means string interpolation, which an interviewer will call out against your own rule.
**Fix:** `SELECT set_config('lock_timeout', $1, true)` with `$1 = \`${QUOTA_LOCK_TIMEOUT_MS}ms\``. The third argument `true` makes it transaction-local, like `SET LOCAL`. Verified: it applies inside the transaction and reverts after `COMMIT`, and a waiting `pg_advisory_xact_lock` fails after ~300 ms with SQLSTATE **`55P03`** (`lock_not_available`). Map exactly that code to 503 `service_busy`.

### R2-M2. The cleanup DELETE doesn't use a selective index; it scans the user's whole history while holding the lock (verified)
**What's wrong:** section 4's cleanup DELETE filters on `user_id, cached=false, status='pending', lease_expires_at`, but the quota index is `(user_id, quota_day) WHERE cached = false`. Only the `user_id` prefix matches, so the DELETE visits **every non-cached row the user has ever had**, not "~5 per day" as the section 3 comment says. On the 100k seed (all non-cached), EXPLAIN shows a **Seq Scan over 100,000 rows (10 ms)** for every reservation, inside the per-user lock.
**Failure scenario:** the interviewer asks "what does a reservation cost for the seeded user?" The answer is a full scan under the lock that serializes that user. It's harmless at the brief's scale, but it's the one query in the quota path that doesn't scale, and the brief asks specifically about "indexes for … quota checks".
**Fix:** add a tiny partial index `CREATE INDEX generations_pending_idx ON generations (user_id) WHERE status = 'pending'` and write the DELETE as `WHERE user_id = $1 AND status = 'pending' AND lease_expires_at < now()` (with a literal predicate, per M3). Verified: an Index Scan, 0.03 ms. (Alternative without a new index: add `AND quota_day >= today - 1`. That takes 0.6 ms, but it ties the lease to "shorter than a day".) Update the section 3 comment.

### R2-M3. Uncaught `pg.Pool` idle-client error crashes the process (verified)
**What's wrong:** sections 7 and 10 set up `pg.Pool` but never attach `pool.on('error', …)`. When the server drops an **idle** pooled connection (Postgres restart, RDS failover, `pg_terminate_backend`, a network blip), the pool emits `'error'`. With no listener, Node treats it as an uncaught exception.
**Failure scenario:** verified: after terminating an idle backend, the process exits with code 1 (`Emitted 'error' event on BoundPool`, `57P01`). In the N-instance setup, a single DB failover kills **every instance at once**. Locally, `docker compose restart postgres` kills the API.
**Fix:** one line, `pool.on('error', err => log.warn(err))`. The pool discards the broken client by itself. (ioredis needs `redis.on('error', …)` as well, to avoid log spam, though it doesn't crash.) Add it to milestone M0's task list.

### R2-M4. Redis commands fail until the client is "ready", so the first SET can be lost (verified)
**What's wrong:** with `enableOfflineQueue: false` (H2), any command sent before the connection is ready fails at once with `Stream isn't writeable and enableOfflineQueue options is false`. Section 5 and `buildApp` don't wait for readiness.
**Failure scenario:** test (b) builds a fresh app, sends `merhaba`, and the ControllableProvider resolves immediately. If the cache SET happens before ioredis has finished connecting (a few ms), it's logged and skipped, `MERHABA` misses, and the required test fails intermittently. In production, the first requests after a start just miss the cache, which is harmless.
**Fix:** create the client with `lazyConnect: true` and `await redis.connect()` at startup (in `server.ts` and in the test helper). If Redis is down at startup, log it and continue, to stay fail-open.

### R2-M5. The provider unit tests in milestone M2 can't use fake timers as designed (verified)
**What's wrong:** section 6 uses `setTimeout` from `node:timers/promises` and `AbortSignal.timeout(ms)`. Milestone M2 says "unit tests with fake timers … without real waiting". Vitest's fake timers (`vi.useFakeTimers()` + `advanceTimersByTimeAsync`) **don't control either one**. Verified: after advancing fake time by 1–5 s, the `timers/promises` sleep hasn't resolved and `AbortSignal.timeout(3000).aborted` is still `false`. Only the global `setTimeout` is faked.
**Failure scenario:** the timeout test hangs until Vitest's 5 s test timeout, or the team "fixes" it with real 3 s waits, which the brief forbids ("Do not use long real-time waits"). Milestone M2's "done when" can't be met.
**Fix (cheapest):** don't use fake timers. Build the provider and `withTimeout` with small injected values in tests (`delayMs: 5`, `timeoutMs: 20`, `hangMs: 10_000`), so the tests run in milliseconds of real time. Alternative: implement `withTimeout` with `new AbortController()` + global `setTimeout` (verified to work with fake timers) and give the fake provider its own sleep on global `setTimeout` with an abort listener.

### R2-M6. The test database is never migrated, and tests and seed need a way to reach the DB (reasoned)
**What's wrong:** milestones M0 and M1 create `app_test` with an init script, but the one-off `migrate` service only migrates the main DB. Nothing runs migrations on `app_test`. The plan also doesn't say how `npm test` and `npm run seed` (run on the host) reach Postgres and Redis: published ports, `TEST_DATABASE_URL` / `TEST_REDIS_URL`. None of these are in section 8. Separately, the runtime image (multi-stage, production dependencies only) probably can't run the seed or the tests inside compose.
**Failure scenario:** a reviewer follows the README's test steps and the tests fail with `relation "generations" does not exist`. The brief requires "setup and test steps" in the README.
**Fix:** a Vitest `globalSetup` that runs node-pg-migrate programmatically against `TEST_DATABASE_URL`. Publish 5432/6379 in compose (or a `docker-compose.test.yml`). Add `TEST_DATABASE_URL` and `TEST_REDIS_URL` to section 8. Make the seed a plain `.sql` file run with `docker compose exec postgres psql -f …`. It's `generate_series` anyway, so it needs no Node.

### R2-M7. Default pool size × 10 instances exhausts Postgres, which is exactly the brief's question (verified)
**What's wrong:** section 10 says "beyond about 8 instances we'd use RDS Proxy or PgBouncer". The brief's delivery question is explicitly about **10 instances**: 10 × `DB_POOL_MAX` 10 = 100 connections, but Postgres 17 defaults to `max_connections` 100 with 3 reserved for superusers (verified), plus the migrate job and any psql session.
**Failure scenario:** under load at 10 instances, new connections fail with `sorry, too many clients already` → 500s. The README answer would describe a setup that breaks at the instance count the question asks about.
**Fix:** default `DB_POOL_MAX` = 5. Reservations hold a connection for ~1 ms, so 5 is plenty; test (a)'s 10 concurrent requests just queue briefly. Say "10 × 5 = 50 < 97" in the answer.

### R2-M8. ALB health check on a DB-dependent `/ready` + ASG ⇒ a DB blip can replace the whole fleet (reasoned)
**What's wrong:** section 10 makes the ALB target group use `/ready`, which checks Postgres. DECISION 22's reason for keeping the DB out of `/health` was "a DB-dependent liveness check would make the ALB drop every instance at once". But the ALB has only one health check, so that's exactly what `/ready` does. Worse, if the ASG uses ELB health checks (the usual setup), unhealthy targets are **terminated and replaced**.
**Failure scenario:** a 1-minute RDS failover. Every instance fails `/ready`, the ALB marks them all unhealthy (it then fails open and routes to all anyway, so nothing is gained), and the ASG starts terminating healthy instances, which turns a 1-minute blip into a fleet restart.
**Fix (keeps decision 22's spirit):** point the target group at `/health` (and keep it returning 503 while draining, if you keep draining at all). Keep `/ready` only as a diagnostic, or drop it (see Over-engineering). Or state that the ASG uses EC2 health checks, not ELB. One sentence in section 10.

---

## Low

| # | Finding | Fix | |
|---|---|---|---|
| R2-L1 | **Cached-hit INSERT has no `quota_day`.** The column is `NOT NULL` with no default, and section 2 step 4 doesn't say what a cached row's `quota_day` is. Inserting one without it fails with a not-null violation, so every cache hit returns 500 (test (b) would catch it at once). | Give the column `DEFAULT ((now() AT TIME ZONE 'UTC')::date)` and say in section 3 that it's meaningless for `cached = true` rows. Or make it nullable with `CHECK (cached OR quota_day IS NOT NULL)`. | verified |
| R2-L2 | **Auth must be an `onRequest` hook.** Fastify parses and validates the body *before* `preValidation`/`preHandler`. With auth in `preHandler`, a request with no `X-User-Id` and bad JSON, a missing prompt or `text/plain` gets **400**, not 401, which contradicts section 2's order. Also, Fastify 5 parses `text/plain` by default, so a text body gives 400 (validation), not 415. | Put the X-User-Id check in `onRequest`. In section 2, say that 415 only applies to other content types. | verified |
| R2-L3 | **Body-limit startup check is wrong.** `PROMPT_MAX_CHARS × 6 + 64` assumes ≤ 6 bytes per code point. A JSON `\uXXXX\uXXXX` surrogate pair is **12 bytes** for one code point (ASCII-only encoders such as Python's `json.dumps` produce this): 2000 escaped emoji = 24,013 bytes → **413**. Leading/trailing whitespace, which the brief says to trim, is unbounded, so no limit can make "the longest valid prompt always fits" true. | Change it to `× 12 + 64` with a default of `32768`, or drop the check and document "bodies over 32 KB → 413, even if the trimmed prompt would be valid". | verified |
| R2-L4 | **Section 10's keep-alive row is factually off.** Fastify 5 already defaults `keepAliveTimeout` to **72 000 ms** (Node's own default is 5 000). Setting 65 000 *lowers* it. Raising `headersTimeout` above it is an old (pre-Node 18) workaround: on Node 24, `headersTimeout` < `keepAliveTimeout` doesn't close idle keep-alive sockets. | Rewrite the row: "Fastify's default 72 s already exceeds the ALB's 60 s". Drop `KEEP_ALIVE_TIMEOUT_MS` and the headersTimeout tweak. | verified |
| R2-L5 | **Shutdown order versus the ALB is described backwards.** With an ASG attached to a target group, the ASG deregisters the instance and waits out the deregistration delay *before* it sends SIGTERM, so "SHUTDOWN_TIMEOUT_MS must be shorter than the deregistration delay" isn't the real constraint. Locally, `docker compose stop` sends SIGKILL after **10 s**, less than `SHUTDOWN_TIMEOUT_MS` 25 s. A `CMD ["npm","start"]` would also put npm, not node, at PID 1. | Use `CMD ["node","dist/server.js"]`. Set `SHUTDOWN_TIMEOUT_MS` to about 10 s, or set `stop_grace_period` in compose. The longest request is about 2 s lock + 3 s provider, so 10 s is enough. | reasoned |
| R2-L6 | **Unmapped errors.** The error-code list has no `not_found` (Fastify's 404) and no `internal_error` (500). A `pg` pool-acquire timeout (`DB_CONNECTION_TIMEOUT_MS`) throws a plain `Error` with no code, so it becomes a 500, while the plan's intent (H2) was "fail instead of piling up", meaning 503. | Add `not_found` and `internal_error`. Map a pool-acquire timeout to 503 `service_busy`. | reasoned |
| R2-L7 | **ControllableProvider can deadlock test (a).** If the test does `await Promise.all(10 requests)` before resolving the provider, the 5 reserved requests never finish. | Give it `waitForCalls(n)` and resolve after 5 calls, or use an auto-resolving provider in test (a). The brief only needs the counts. | reasoned |
| R2-L8 | **Doc consistency.** DECISIONS #16 points to "PLAN.md section 10" for input safety (it's section 9), and #17 points to "section 9" for configuration (it's section 8). They were not updated after the L5 renumbering. Milestones M1–M5 and round 1 findings M1–M8 share IDs: milestone M3's task "section 4, including M1, M2, M4" and section 10's "(M3 task)" are ambiguous. Section 9 says Fastify "strips" `__proto__`; it actually **rejects** the body with 400 (`FST_ERR_CTP_INVALID_JSON_BODY`, verified), which maps to `invalid_body`. | Fix the two section numbers. Rename the review references to `DR-M1…` or the milestones to `MS0…`. Correct the `__proto__` row. | verified |
| R2-L9 | **`count(*)` comes back as a string** from `pg` (bigint → string, verified). `count >= DAILY_QUOTA` still works through JS coercion, but TypeScript will complain, and it's an easy trap. | `SELECT count(*)::int`. | verified |

---

## Over-engineering

None of this breaks anything, but each item costs build time, adds an interview surface, and earns no points. Where the plan's claim is wrong, that's noted above.

- **The multi-instance test (milestone M3)** proves nothing beyond test (a). Within one instance the 10 concurrent requests already use up to 10 separate Postgres sessions, and the advisory lock works per session, not per pool or process. Two `buildApp`s in one process exercise exactly the same path. Cut it and say this in the README/interview, or keep it only if it's free after milestone M5.
- **`KEEP_ALIVE_TIMEOUT_MS` + the headersTimeout tweak:** a no-op given Fastify's 72 s default (R2-L4).
- **`trustProxy: true` + request ID from `X-Amzn-Trace-Id`:** nothing in the app uses the client IP (IP rate limiting is out of scope), and neither can be shown locally. `trustProxy: true` trusts *every* hop, so `request.ip` becomes the client-forged left-most `X-Forwarded-For` value. If you keep it, use `trustProxy: 1`.
- **`/ready` with a draining flag + a 25 s graceful drain:** with an ASG, deregistration happens before SIGTERM (R2-L5), and the DB-dependent `/ready` is harmful as the ALB check (R2-M8). `/health` + `app.close()` on SIGTERM covers it.
- **Config sprawl:** 20 variables plus four cross-checks. Keep the ones the brief names (quota, prompt length, limits, TTL, provider timeout, body limit) and the ones tests need. `KEEP_ALIVE_TIMEOUT_MS`, `SHUTDOWN_TIMEOUT_MS` and the three `FAKE_PROVIDER_*` variables can be constants. Live-config talk can stay in LATER.

---

## Checked and fine

- **Quota reservation logic** (lock → cleanup → count → insert → commit). Under READ COMMITTED, each statement after the lock sees the previous holder's committed row: the lock is released after the commit becomes visible. Pending rows count, cached rows don't, and nothing can push the count past `DAILY_QUOTA`. The success UPDATE `WHERE status='pending'` versus a concurrent cleanup DELETE is serialized by the row lock: whichever runs second re-checks its condition, so there's no double use and no ghost success (M1 applied correctly). The release DELETE and the success UPDATE need no advisory lock.
- **`hashtextextended(text, 0)`** returns `bigint` and feeds `pg_advisory_xact_lock(bigint)`. **`make_interval(secs => $1)`** with a JS number works. **`lock_timeout`** applies to advisory-lock waits (55P03). All verified on PG 17.12.
- **History index and keyset:** `(user_id, created_at DESC, id DESC) WHERE status='succeeded'` with `(created_at, id) < ($2, $3)` passed as bind parameters (ISO string + uuid string) gives an Index Scan with the row comparison **inside the Index Cond** and no Sort, for both the first page and a deep page (0.02–0.04 ms on 100k rows). Both index columns are DESC, so the row comparison matches. Verified.
- **The quota count** uses `generations_quota_idx` on both columns (Bitmap Index Scan). Verified.
- **`timestamptz(3)`:** Postgres *rounds* to ms (`.1235` → `.124`); JS `Date` holds exactly ms, so cursors round-trip exactly. Verified.
- **`created_at = now()` on success versus paging:** pending rows are invisible to history, and on success the row moves to the top (newer than anything a paging client has seen), so it's never skipped or repeated within a pass. The only theoretical gap is a row committing with a `created_at` older than a cursor the client already holds. That's a microsecond window and only the user's own concurrent writes, which is normal keyset behaviour and not what the brief's "same createdAt" rule is about. Interview note: a generation reserved at 23:59:59.9 and finished at 00:00:00.2 counts for day D but shows a D+1 `createdAt`, which is correct by design (the quota is charged at reservation).
- **Cache semantics:** a hit is served before the quota check (exhausted users still get it), it's saved to history, it doesn't call the provider, the cache is shared, only successes are stored, and the SET happens before the response (H3).
- **502/504 don't count,** the quota survives restarts (it's in Postgres), the provider isn't called after a 429, 400s happen before any quota or provider work, and limit/cursor validation and the README contents list are all covered.
- **PgBouncer transaction pooling:** `pg_advisory_xact_lock` and transaction-local `set_config` both work there.
- **`service_completed_successfully`** for the one-off migrate service is correct compose v2 usage.
- **Milestone order and size** (~9.75 h) are still realistic once the multi-instance test and section 10 extras are trimmed.
