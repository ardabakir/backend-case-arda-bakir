# Code review: M3 (POST /v1/generations, quota, cache)

Reviewer: independent subagent, 2026-12-12. Scope: everything uncommitted (`git diff HEAD` plus the new files under `src/` and `test/`).

## Summary

The core is correct. The reserve transaction matches PLAN section 4 exactly: the lock and `lock_timeout` are transaction-scoped, "today" comes from the DB clock and matches the column default inside the same transaction, every exit path rolls back, and the connection is always released (destroyed if ROLLBACK itself fails). Finalize and release only touch `pending` rows, so a slot can't be double-freed and a succeeded row can't be deleted. Cache hits are `cached=true` and never counted, and 502/504 always release the slot. I found no way to exceed the quota. Redis down (`stop`) and Redis hung (`pause`) both fail open: about 320 ms and 735 ms per request, always 201. `docker compose restart postgres` under load gave 56 × 201 and 4 × 503 `service_busy`, with no 500s. `npm test` passed 10 runs in a row (163/163) and the typecheck is clean.

The main problem is in the tests. **Required test (a) passes with the advisory lock removed, every time** (M3-1). Two smaller test gaps let mutations through (M3-2, M3-3). There are also two runtime issues (M3-4, M3-5) and one decision that needs my sign-off (M3-6).

---

## M3-1 (medium): required test (a) can't detect a missing lock; the multi-instance test fails only by hanging

**Where:** `test/integration/generations.test.ts:22` (`createTestApp(provider)` uses the default `DB_POOL_MAX=5`), `:32-33`, `:111-112`

**What's wrong:** the default pool has 5 connections, the same as `DAILY_QUOTA`. Only 5 of the 10 requests can be inside `reserve()` at once, and those 5 are allowed to succeed anyway. Each of the other 5 gets a connection only after a COMMIT has released one. It then needs four round trips (BEGIN, set_config, DELETE, COUNT) before it counts, and by then all 5 inserts are committed. So the pool, not the lock, keeps the test green. The test passes on luck, not on what it claims to check.

**Failure scenario:** someone removes or breaks `pg_advisory_xact_lock` (or changes the scope). The graded test (a) stays green, and only the repository-level test with `max: 10` catches it.

**Verified:** I replaced the lock line with a comment and ran the generations and repository tests 6 times. Test (a) passed all 6 times. The multi-instance test (two pools, so 10 connections) failed all 6 times, but by **timeout (3 s)** rather than an assertion: the 6th to 10th provider calls arrive after `resolveAll()`, so nothing ever resolves them. Then I wrote a scratch variant of test (a) with `DB_POOL_MAX: '10'`, a 50 ms check that `callCount` stays at 5 while the first 5 are held, and late calls resolved too. Without the lock it failed 10/10 with `inFlight: 10` and a clear assertion diff. With the lock it passed 10/10. With pool 5 and no lock it still passed 10/10, which confirms the cause. `src` was restored byte-identical afterwards.

**Fix:** in test (a) and the multi-instance test:
1. Create the app(s) with `{ DB_POOL_MAX: '10' }` (the multi-instance pair can keep 5 each).
2. After `waitForCalls(5)`, wait briefly (for example 50 ms) and assert `provider.callCount === 5`. That checks "never more than 5 in flight" directly.
3. Make late calls resolve, so a regression fails on an assertion instead of a hang. For example, add a `releaseAll()` to `ControllableProvider` that resolves the current calls and switches to auto-resolve.

Add a one-line comment explaining why the pool is larger than the quota.

## M3-2 (low): the "finalize → cache set → respond" order test passes with `cache.set` not awaited

**Where:** `test/unit/service/generation-service.test.ts:55`, `test/helpers/fakes.ts` (`FakeCache.set` pushes `'cache.set'` synchronously), and the code it guards, `src/service/generation-service.ts:55`

**What's wrong:** the event is recorded when `set()` is *called*, not when it *finishes*. The DR1-H3 guarantee is that the response waits for the SET, and that is never tested.

**Verified:** I changed `await cache.set(key, result)` to `void cache.set(key, result)` and the whole suite passed (163/163). Test (b) only passes because a local Redis SET is fast. Restored afterwards.

**Fix:** give `FakeCache` an optional deferred `set` (or push `'cache.set:done'` after an `await`). Add a test that `create()` hasn't resolved while `set` is still pending.

## M3-3 (low): nothing tests that `lock_timeout` is transaction-local (R2-M1)

**Where:** `src/repo/generation-repository.ts:59`

**What's wrong:** the `true` argument of `set_config` is what stops a 2 s `lock_timeout` from leaking to the next user of the pooled connection. No test fails without it.

**Verified:** I changed `true` to `false` and the full suite passed (163/163). Restored afterwards.

**Fix:** a repository test with a `max: 1` pool. Call `reserve()`, then `SHOW lock_timeout` on the same pool and expect `'0'`.

## M3-4 (low): an unresponsive Postgres makes requests hang with no upper bound

**Where:** `src/repo/pool.ts:13-17` (no `query_timeout` / `statement_timeout`). It is M0 code, but M3 is the first to run queries per request.

**What's wrong:** `connectionTimeoutMillis` only limits *opening* a connection. If the pool holds a live idle connection and Postgres stops answering without closing the socket (a network partition or a frozen host), the query waits until TCP gives up, which takes minutes. Each stuck request holds a pool connection. After 5 of them, every other request on that instance gets 503 after 2 s. On SIGTERM, shutdown hits its 9 s limit and exits with code 1. The PLAN M3 "done when" only covers a clean restart, which works.

**Verified:** I warmed the pool with 3 requests, ran `docker compose pause postgres`, and sent a POST: no response within `curl -m 15` (`000 15.01`). With a cold pool the same test gives 503 after 2.0 s. Unpaused afterwards; the stack is healthy.

**Fix:** set `query_timeout` on the pool (client-side, for example 5000 ms; it must exceed `QUOTA_LOCK_TIMEOUT_MS`), so a stalled query rejects and maps to 503. In `reserve()`, pass the error to `client.release(err)` when the failure was a timeout, so the connection is destroyed rather than reused. If that's too much for the deadline, list it as a README known gap or interview note.

## M3-5 (low): "postgres idle client error" logs the whole pg client object (about 3.7 KB per line)

**Where:** `src/repo/pool.ts:22`

**What's wrong:** pg-pool attaches the client to the error (`err.client`), and pino's error serializer copies every enumerable property. Each line includes `connectionParameters`, the type parser tables, and so on. The password is not in it, because pg makes it non-enumerable (checked: 0 matches).

**Verified:** I ran `docker compose restart postgres` with the API idle. The log line is 3,709 characters, mostly the `"client":{...}` dump. You get one line per idle client (up to `DB_POOL_MAX`) per instance on every DB restart.

**Fix:** `pool.on('error', (err) => log.error({ err: { message: err.message, code: (err as { code?: string }).code } }, 'postgres idle client error'))`. Alternatively, strip `client` before logging.

## M3-6 (low, needs my sign-off): DECISIONS #40 changes the returned prompt from "trimmed original" to its NFC form

**Where:** `src/domain/prompt.ts:14,24`; DECISIONS.md #40

**What's wrong:** PLAN section 3 says `prompt` is the "trimmed original", and section 2 says "the requesting user's own trimmed prompt". The code stores and returns `raw.normalize('NFC').trim()`. Section 10 only asks for NFC *for the cache key and the length*. The brief says only "trim". The working rules required asking before changing behaviour the plan specifies. This decision was logged but not asked about.

**Failure scenario:** a client sends the decomposed `"café"` and gets back `"café"`. If the client matches the returned prompt against what it sent byte for byte, the match fails.

**Verified:** I sent `"  café  "` to the running API. The response prompt code points are `63 61 66 e9`.

**Fix:** either confirm and keep #40 (it's defensible: canonically equivalent, and the stored string is the one that was validated), or return `raw.trim()` and run the NFC-based checks on a separate variable. The second is a two-line change.

---

## Checked and fine

- **Reserve transaction** (`generation-repository.ts:51-105`): BEGIN → local `lock_timeout` → per-user xact lock → expired-pending DELETE → count with literal `cached = false` and the DB UTC day → insert with the default `quota_day`. The same `now()` is used across the transaction, so the count day and the insert day always match, even when the lock wait crosses midnight. ROLLBACK on the quota path and on every throw; `client.release(broken)` runs in `finally`; a `pool.connect()` failure maps to 503.
- **Mutations caught by the tests:** counting cached rows, counting yesterday, deleting live pending rows, skipping release on 502/504, removing the cache SET. Removing the lock is caught by the repository test and (by timeout) the multi-instance test.
- **Finalize and release** only touch `status = 'pending'`, so a slot can't be double-freed or a succeeded row deleted. A finalize after lease expiry, before cleanup, still succeeds and keeps its slot. An expired-and-cleaned reservation returns `reservation_expired` and still caches the result (DR1-M1).
- **502/504 never count:** the slot is released, and a failing release is logged while the client still gets its 502/504. Only successful results are cached; the second `error …` request returns 502 again.
- **Cache:** the key is `gen:v1:` + sha256(normalized); TTL is from config (600, checked in a test); a malformed entry is a miss. Redis stopped → `Stream isn't writeable` → miss or skip, about 320 ms. Redis paused → `Command timed out` (200 ms each), about 735 ms. Recovery after `start`/`unpause` is automatic and the hit works again.
- **HTTP:** no user plus an oversized body, a 415 content type or broken JSON → 401. text/plain → 400 `invalid_body`. `__proto__`, arrays, `null`, an empty body → 400. NUL and a lone surrogate → `invalid_prompt`. `İSTANBUL TIMEOUT` → 201, normalized with plain `toLowerCase` (#15). The 201 body has exactly the five keys, with an ISO `createdAt`.
- **Statelessness:** no per-process maps. Fakes and `ControllableProvider` live only under `test/`.
- **Wiring:** `server.ts` builds the repository, cache and provider after Redis connects. Shutdown order is app → pool → Redis. The fake provider honours the abort signal, so no 30 s timers are left behind.
- **DECISIONS #41–45** are sound and consistent with the brief and the plan. #43 (finalize throws → 503, the lease frees the slot) matches what I saw during the restart test.
- **Stability:** 10 consecutive `npm test` runs all passed 163/163, in under 1 s each. `src/` and `test/` are byte-identical to their state before the review. The compose stack is left running and healthy.

## Resolution (2026-12-12)

| Finding | Outcome |
|---|---|
| M3-1 | Fixed. Test (a) uses `DB_POOL_MAX: '10'` (the two multi-instance apps have 5 + 5), so only the lock can hold the requests to 5. After 5 provider calls are in flight, both tests wait 50 ms, assert exactly 5 in flight, then `releaseAll()` (a new `ControllableProvider` method: resolves current and late calls), then check 5 × 201, 5 × 429 and 5 rows. Advisory lock removed: both tests failed 5/5 runs with `expected { inFlight: 10 } to deeply equal { inFlight: 5 }` in under 100 ms (no hang). Lock restored (`cmp` byte-identical): both passed 5/5. |
| M3-2 | Fixed. `FakeCache.holdSet` keeps `set()` pending until `releaseSet()` and logs `cache.set:done` when it finishes. New test: `create()` hasn't settled 20 ms after `cache.set` started, and resolves only after the release. The order tests now expect `cache.set:done` last. |
| M3-3 | Fixed. Repository test with a `max: 1` pool: `SHOW lock_timeout` after `reserve()` equals the value before it (not `2s`). |
| M3-4 | Fixed. `query_timeout: QUERY_TIMEOUT_MS` (5000 ms constant in `src/repo/pool.ts`, DECISIONS #46). pg rejects with "Query read timeout"; `pool.query` destroys the connection via `release(err)`; `reserve()` skips the ROLLBACK on a query timeout and calls `release(err)` (pg then destroys the socket, since a query is still active). "Query read timeout" → 503 `service_busy` (unit test in `app.test.ts`). Config rejects `QUOTA_LOCK_TIMEOUT_MS` ≥ 5000. New repository test: a reserve stuck past a 100 ms query timeout rejects in < 1 s and leaves `totalCount` 0. Live: warm pool, `docker compose pause postgres`, POST → 503 `service_busy` in 5.01 s; after `unpause` the next 3 POSTs → 201 (~0.3 s). |
| M3-5 | Fixed. The idle-client listener logs only `{ message, code }`. Unit test with a fake `err.client`. Live `docker compose restart postgres`: the log line is 225 characters (was 3,709). |
| M3-6 | Fixed as described in the review's second option, with my approval. `validatePrompt` returns `raw.trim()`; NFC is used only for the length check and in `normalizePrompt` (cache key, provider input). DECISIONS #40 updated. New unit test: `"  cafe\u0301  "` comes back as `"cafe\u0301"`. Live: response code points `63 61 66 65 301`. |

Verification: `npm run typecheck` clean; `npm test` 5 runs in a row, 172/172 each. API rebuilt (`docker compose up -d --build --wait api`), smoke: `merhaba` 201 `cached:false`, `MERHABA` 201 `cached:true`; `error deneme` 502; `timeout deneme` 504 in 3.02 s; 10 parallel → 5 × 201, 5 × 429. Stack left running and healthy.
