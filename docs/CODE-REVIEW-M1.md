# Code review: M1 (schema, migrations, seed, test global setup)

Reviewed 2026-12-12 against the brief (sections 5 and 7), PLAN.md sections 2–4, 7 and 12 (M1), and DECISIONS #38–39. Every finding below was reproduced against the running compose stack.

## Summary

M1 is in good shape. The migration matches PLAN section 3 column for column, and the two extra CHECKs (DECISIONS #38) fit every write that PLAN sections 2 and 4 plan to make. EXPLAIN on the seeded `app` database and on the near-empty `app_test` shows all three planned queries on their partial indexes: the history first page and a deep keyset page (an Index Scan on `generations_history_idx` with the row comparison in the Index Cond and no Sort, including the generic plan), the quota count (an Index Only Scan on `generations_quota_idx`), and the pending cleanup (on `generations_pending_idx`). The seed loads 100k rows in about 0.7 s and can be re-run. There are no high or medium findings. There are five low ones. Running two integration suites at once fails. Two schema tests would still pass if the thing they check were broken. The seed leaves `seed-user` thousands of rows over today's quota. And the error you get when Docker is down is a raw socket error.

## Findings

### M1-1 (low): two integration runs at the same time collide in globalSetup
- **Where:** `test/global-setup.ts:20-26` (runner call) and `:28-34` (TRUNCATE).
- **What:** node-pg-migrate 9 takes `pg_try_advisory_lock` with `advisoryLockMode = "fail"` by default (`node_modules/node-pg-migrate/dist/bundle/index.js:3474-3480`). So a second `vitest run --project integration` started while the first one is still migrating fails at once with "Another migration is already running". If you switch the mode to `wait`, a worse problem shows up: the second run's `TRUNCATE generations` wipes the rows of tests that are still running in the first run, and they fail for no visible reason.
- **Scenario:** you run `npm run test:integration` in two terminals, or `vitest` in watch mode next to `npm test`.
- **Verified:** I started two `npx vitest run --project integration` runs in parallel 5 times. The second run failed with `Error: Another migration is already running. Advisory lock mode is set to 'fail'.` all 5 times (exit 1).
- **Fix:** the simplest option is to document "one integration run at a time" (README or a comment). For a code fix, open a dedicated `pg.Client` at the start of `setup()`, take `pg_advisory_lock(<constant>)` on it (this one waits), keep it until a returned teardown function runs, then unlock and close it. A second run then waits for the first one to finish instead of failing or truncating under it.

### M1-2 (low): the CHECK tests only compare the SQLSTATE, so "an unknown status" passes without the status CHECK
- **Where:** `test/integration/schema.test.ts:67-77` (with `tryInsert` at `:16-34`).
- **What:** every rejection case asserts only `23514`. The `{ status: 'failed' }` row has no lease, so it also breaks `generations_lease_when_pending` (`status = 'succeeded' OR lease_expires_at IS NOT NULL`). The test therefore stays green even if `CHECK (status IN (...))` is removed. If that CHECK were lost, a `failed` row with a lease would be accepted, and nothing would catch it.
- **Verified:** in a transaction on `app_test` that I rolled back, I ran `ALTER TABLE generations DROP CONSTRAINT generations_status_check`. Inserting `status='failed'` with no lease was then rejected by `generations_lease_when_pending`, so the test would pass. Inserting it with a lease succeeded.
- **Fix:** have `tryInsert` return `err.constraint` as well, and assert the constraint name (`generations_status_check`, `generations_user_id_check`, `generations_result_when_succeeded`, `generations_lease_when_pending`, `generations_cached_is_succeeded`). For the status case, also pass a `lease_expires_at`, so that only one constraint applies.

### M1-3 (low): the `quota_day` default test can't tell UTC from the session time zone
- **Where:** `test/integration/schema.test.ts:42-50`.
- **What:** the server's `TimeZone` is `UTC` (`SHOW timezone`), and `pg` doesn't set a session time zone. A default of `CURRENT_DATE` or `now()::date` would therefore give the same value, and the test would still pass. The test doesn't check the UTC-day rule that the brief (section 2) and DR1-M4 are about.
- **Verified:** with `SET LOCAL timezone = 'Etc/GMT-14'` (in a transaction I rolled back), `current_date` was `2026-12-13` while the column default gave `quota_day = 2026-12-12`. So the migration is correct, but only a test that runs under a non-UTC session would show that.
- **Fix:** in that test, run the insert on one client after `SET timezone = 'Etc/GMT-14'`, and assert `quota_day = (now() AT TIME ZONE 'UTC')::date`. To make it hold at any hour, also assert that `quota_day` differs from `current_date` when they differ (or run it under both `Etc/GMT-14` and `Etc/GMT+12`).

### M1-4 (low): the seed puts `seed-user` about 2,000 rows over today's quota
- **Where:** `db/seed.sql:16-28`.
- **What:** the rows go back from `now()`, and three in four are non-cached. So today's UTC day gets about 2,175 non-cached rows, and the user's 25,000 non-cached rows overall average about 1,000 per day. That breaks the invariant written in the migration comment (`001_generations.sql:31`, "at most DAILY_QUOTA rows"). Two effects: (a) any POST as `seed-user` returns 429 for the rest of the day, which is confusing if someone demos with that user; (b) an EXPLAIN of the quota count on the seed scans 2,175 index entries, where production would scan at most 5. The history EXPLAIN that the brief asks for is not affected.
- **Verified:** on `app`, `count(*) WHERE user_id='seed-user' AND cached=false AND quota_day=today` was 2,175 (from the Index Only Scan's `rows=2175`), with 25,000 non-cached rows in total over 24 days.
- **Fix:** start the series a day back (`date_trunc('day', now()) - interval '1 ms' - ...`), so today has no seeded rows. Optionally make all but the first 5 rows of each day `cached = true`, to keep the per-day invariant. Or keep it as is, and say in the seed's comment and the README that `seed-user` is over quota.

### M1-5 (low): with Docker down, the failure is quick but the message is raw
- **Where:** `test/global-setup.ts:20-43`.
- **What:** nothing hangs (each case fails in under 0.5 s, exit 1). But the output doesn't say what to do. Postgres down prints two bare `Error: connect ECONNREFUSED ::1:5432` / `127.0.0.1:5432` "Unhandled Error" blocks. Redis down prints `[ioredis] Unhandled error event: AggregateError` and then `Error: Connection is closed.`, and by then `app_test` has already been migrated and truncated. Also, `npm test` (both projects) runs **no** unit tests when Docker is down, because a failing globalSetup aborts the whole run. Only `npm run test:unit` works without Docker, which matches DECISIONS #39 but is easy to trip over.
- **Verified:** I ran the suites with `TEST_DATABASE_URL=…:5999…` and with `TEST_REDIS_URL=redis://localhost:6999/1`, for `test:unit`, `test:integration` and `vitest run`.
- **Fix:** wrap the connect and migrate steps in a try/catch that rethrows `new Error("Postgres/Redis for tests not reachable at <url>. Run 'docker compose up -d postgres redis' first", { cause })`. Add `redis.on('error', () => {})` and `retryStrategy: () => null` so ioredis doesn't print an unhandled-error event. Check Redis with a PING before the TRUNCATE. Say in the README that `npm test` needs Docker and `npm run test:unit` doesn't.

## Checked and fine
- The schema matches PLAN section 3 exactly (types, NOT NULLs, defaults, `timestamptz(3)`, three partial indexes with literal predicates). `\d generations` on both databases agrees.
- DECISIONS #38's CHECKs are compatible with every planned write: `insertCached` (cached, succeeded, result), reserve (pending, lease, no result), finalize (`succeeded` + result + `lease_expires_at = NULL`), release (DELETE).
- The `quota_day` default is the UTC day even when the session time zone is UTC+14 (verified). `created_at` round-trips through a JS `Date` (that test would fail for a microsecond column about 999 times in 1,000).
- EXPLAIN (ANALYZE) on 100k seeded rows: first page 4 buffers and a deep page 5 buffers, both an Index Scan on `generations_history_idx` with no Sort. A `force_generic_plan` prepared history query and quota query still use the partial indexes, because their predicates are literals. On the near-empty `app_test`, the same index plans are chosen.
- node-pg-migrate: SQL `-- Up/-- Down Migration` markers parse. `down` drops the table and removes the `pgmigrations` row, `up` re-applies it, and a second `up` prints "No migrations to run!". Migrations run in filename order. The advisory lock is per database, so the compose `migrate` service (`app`) and the tests (`app_test`) don't block each other. `node-pg-migrate` is a runtime dependency, and `migrations/` is copied into the image.
- Seed: exactly 100,000 rows for one user, 33,334 distinct `created_at` (ties in groups of 3), 25% cached, `quota_day` matches the `created_at` UTC day. DELETE + INSERT run in one transaction, followed by ANALYZE. Re-runnable. About 0.7 s for the INSERT (timed inside a transaction I rolled back; `app` data is unchanged).
- The globalSetup guards reject a database name that doesn't end in `_test`, and a Redis URL with no DB or DB 0 (including `redis://host:6379/`).
- Vitest projects: `npm run test:unit` passes with unreachable DB and Redis URLs (the integration globalSetup doesn't run). `npm test` runs 67 tests. `npm run typecheck` is clean.

---

## Resolution (2026-12-12)

| Finding | Outcome |
|---|---|
| M1-1 | **Fixed.** `test/global-setup.ts` holds a Postgres advisory lock (a waiting `pg_advisory_lock`, separate from node-pg-migrate's) on its own client for the whole run and releases it in the teardown it returns. Two parallel `--project integration` runs: both passed 3 times out of 3 (before: the second failed 5 times out of 5). |
| M1-2 | **Fixed.** `tryInsert` returns `"<SQLSTATE> <constraint or column>"`, and each case asserts the exact constraint. The unknown-status case now has a lease, so only `generations_status_check` can reject it. |
| M1-3 | **Fixed.** The `quota_day` default is tested in `Pacific/Kiritimati` (UTC+14) and `Etc/GMT+12` (UTC-12) sessions. Together they span 26 hours, so at any moment one of them is on a different date than UTC; a separate test asserts that, so the check can't go blind. |
| M1-4 | **Fixed.** The seed rows end at 23:59:59.999 yesterday (UTC), so `seed-user` has its full quota today. The seed prints `rows_today` (0). The ties and 33,334 distinct timestamps are unchanged. |
| M1-5 | **Fixed.** globalSetup connection failures name the target and say to run `docker compose up -d`, or `npm run test:unit` for the tests that need no Docker. pg's empty `AggregateError` message falls back to its code (`ECONNREFUSED`). |
