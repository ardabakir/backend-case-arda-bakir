# Design review: PLAN.md

Date: 2026-12-12 · Reviewer: Claude · Status: **all fixes accepted 2026-12-12 and folded into PLAN.md; D1/D2 settled later in DECISIONS #52–53**

Each finding has a proposed fix. Severity: **High** = would break a requirement in the brief · **Medium** = a real bug under some conditions, or a likely question in the interview · **Low** = polish.

Two findings (H1, H2) were checked by running Fastify 5 and ioredis 5 on Node 24; they are not guesses.

---

## High

### H1. Fastify turns non-string prompts into strings (verified)
By default Fastify's validator converts types. `{"prompt": 123}` arrives as `"123"`, `{"prompt": true}` as `"true"`, and both get **201**. The brief says `prompt` must be a string.
**Fix:** turn off type conversion for request bodies (`ajv.customOptions.coerceTypes: false`), and add a test that `{"prompt": 123}` → 400. Query parameters (`limit`) are always strings, so we parse those ourselves.

### H2. ioredis buffers commands in memory without limit while Redis is down (verified)
By default `enableOfflineQueue: true`, `maxRetriesPerRequest: 20`, and no command timeout. When Redis is down, every cache lookup waits in an in-memory queue. That stalls requests ("fail-open" never kicks in) and is exactly the "in-memory structure that grows without limit" that brief requirement 6 forbids.
**Fix:** `enableOfflineQueue: false`, `maxRetriesPerRequest: 0` or `1`, and `commandTimeout` around 200 ms (configurable as `REDIS_COMMAND_TIMEOUT_MS`). Any Redis error or timeout counts as a cache miss. The same applies to Postgres: `pg.Pool` with `connectionTimeoutMillis` set, so requests waiting for a connection fail instead of piling up.

### H3. The cache write must finish before the response is sent
If the Redis `SET` runs in the background after we reply, required test (b) (`merhaba` then `MERHABA` straight away) can race and get `cached:false`.
**Fix:** order on success: finalize the row in the DB → `await` the cache `SET` (errors are logged, never thrown) → respond 201.

---

## Medium

### M1. The success UPDATE can find no row
If the process pauses longer than the lease (a long GC pause, a frozen container, a slow DB), another request can delete our expired `pending` row and take the slot. Our later `UPDATE` then changes 0 rows. If we still returned 201, the user would get an unsaved result, and an insert at that point could exceed the quota.
**Fix:** `UPDATE ... WHERE id = $1 AND status = 'pending' RETURNING ...`. If no row comes back, log it, still write the result to the cache (that doesn't use quota), and return **503** `{ "error": "reservation_expired" }`. We'd mention this in the interview as the one known limit of the lease design.

### M2. Waiting for the per-user lock ties up pool connections
`pg_advisory_xact_lock` waits while holding a pool connection. One user sending 50 parallel requests would occupy every connection, and other users would be stuck waiting.
**Fix:** `SET LOCAL lock_timeout = '2s'` in the reservation transaction (configurable as `QUOTA_LOCK_TIMEOUT_MS`). A request that times out gets 503. Normally the lock is held for about a millisecond, so this only matters under abuse.

### M3. The partial indexes only work if the predicate is written literally
`WHERE status = 'succeeded'` and `cached = false` must be written as literals in the SQL. If they're passed as `$2`, Postgres can't prove a reusable query plan matches the partial index, and the history query falls back to a slow scan. The same goes for the cleanup `DELETE`, which must also say `AND cached = false` to use the quota index.
**Fix:** write these as literals, and add a code comment explaining why.

### M4. Compute "today" in the database, not in Node
The plan passes `$today` from the app. With several instances, their clocks can disagree near midnight.
**Fix:** use `(now() AT TIME ZONE 'UTC')::date` inside SQL, the same clock already used for `lease_expires_at`.

### M5. Mixed units in the startup check
"Lease (seconds) > provider timeout (ms)" compares two different units.
**Fix:** convert both to ms and require the lease to be at least the provider timeout plus 5 s of margin.

### M6. Test isolation
If tests share a DB and Redis, or reuse prompts, a prompt cached by an earlier test turns into a cache hit. Test (a) would then see fewer than 5 quota rows and fail at random.
**Fix:** a separate `app_test` database; `FLUSHDB` on a separate Redis DB number (`/1`) and `TRUNCATE` before each test; a unique user ID per test. The manual verification flow also uses a new user for each step.

### M7. 502 vs 504 must depend on why the call ended
**Fix:** if our timeout signal fired → 504, otherwise → 502. `withTimeout` also races the provider promise, so a provider that ignores the signal still produces a 504 on time.

### M8. Error responses all have the same shape
Fastify's own errors (validation, 413, 415 wrong content type) have a different JSON shape.
**Fix:** one error handler that maps everything to `{ "error": "<code>" }`: `unauthorized`, `invalid_prompt`, `invalid_limit`, `invalid_cursor`, `payload_too_large`, `quota_exceeded`, `provider_error`, `provider_timeout`, `reservation_expired`.

---

## Low

| # | Finding | Fix |
|---|---|---|
| L1 | Cursor decoding must reject anything unexpected (a bad UUID or timestamp would otherwise reach Postgres and cause a 500) | strict decode: base64url → JSON → valid ISO date + UUID, otherwise 400 |
| L2 | Cached hits have no limit, so a user can add any number of history rows | the brief allows it; rate limiting is out of scope → listed in the README's known gaps |
| L3 | Seed: rows must be `status='succeeded'`, and `ANALYZE` must run afterwards, or EXPLAIN is misleading | in the seed script |
| L4 | EXPLAIN should show both the first page and a deep page (with a cursor) | both in the README, or one if space runs out |
| L5 | Section 8 is missing in the numbering | renumber |
| L6 | Fastify returns 415 if `Content-Type` isn't JSON | fine; mapped by M8 |

---

## Delivery risks (need your input)

### D1. The 250-word README
Code blocks (EXPLAIN output, commands) would use up the budget if they counted as words.
**Proposal:** prose ≤ 250 words; code blocks and the separate Redis Q&A section aren't counted, and we say so in one line. The AI statement goes in the prose and counts.

### D2. What goes into the zip?
`docs/` currently holds PLAN.md, DECISIONS.md, LATER.md, this review, and the company's own PDF. The brief allows AI, so including the planning docs is honest and shows the process. But they contain internal notes, such as "Claude implements".
**Options:** (a) ship `docs/` as it is · (b) ship a cleaned `docs/` without the PDF · (c) leave `docs/` out of the zip (`export-ignore`) and keep it locally only.
**Recommendation:** (b). The decision log and plan show your design thinking, which is what the interview will be about.

---

## Not changed (checked, fine as is)
- The keyset pagination design and the `timestamptz(3)` choice
- Option B's lock → cleanup → count → insert order
- Fail-open cache and the quota stored in Postgres
- Fake provider design and the controllable test provider
- Milestone order and size (about 9 h plus reviews; it fits before Sunday evening)
