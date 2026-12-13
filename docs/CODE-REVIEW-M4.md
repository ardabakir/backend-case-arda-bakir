# Code review: M4 (GET /v1/generations, history)

Reviewed 2026-12-13 against the uncommitted M4 diff (`git diff HEAD` plus the new untracked files), the brief (section 4 History, 5, 6), PLAN.md sections 2/3/7/12 and DECISIONS #47–#50.

## Summary

M4 is solid. Keyset paging on `(created_at, id)` is correct on ties and at millisecond precision, the `limit + 1` rule is right on full and partial last pages, pending rows and other users' rows never appear, and the EXPLAIN claims in docs/EXPLAIN.md reproduce exactly (custom and forced-generic plans, first and deep page: Index Scan on `generations_history_idx`, no Sort, row comparison as an `Index Cond`, 4–5 buffers). The tests are strong: every pagination mutation I tried was caught. I found one real bug, where one cursor value makes Postgres throw and gives a 500. That contradicts DECISIONS #48 ("never a 500 from Postgres"). I also found one low-severity paging anomaly under concurrent finalizes. It is inherent to the design and should be documented, not fixed. `npm test` passed 5/5 runs (271 tests), and also with `TZ=Asia/Kathmandu` and `TZ=America/St_Johns`.

## Findings

### M4-1 (medium): a cursor dated year 0000 passes decoding and gives 500 internal_error

- **Where:** `src/domain/cursor.ts:21` (`ISO_MS`) and `:59–62` (the round-trip check); the error surfaces in `src/repo/generation-repository.ts:165`.
- **What's wrong:** `ISO_MS` accepts any 4-digit year. JS `Date` has a year 0 (`new Date('0000-01-01T00:00:00.000Z').toISOString()` round-trips to the same string), so `decodeCursor` accepts it. Postgres has no year 0, so `'0000-…Z'::timestamptz` throws `22008 date/time field value out of range`. `toErrorCode` maps that to `internal_error`.
- **Failure scenario:** any client (or fuzzer) sends a hand-made cursor `base64url({"createdAt":"0000-01-01T00:00:00.000Z","id":"<uuid>"})` and gets a 500 plus an error-level log line, not a 400. This breaks DECISIONS #48 and DR1-L1 ("a bad cursor is a clear 400, never a 500 from Postgres"). It is the only bad value I found: negative or 6-digit years are rejected by the regex, and years 0001–9999 are valid in Postgres (year 0001 returned `200 {"items":[],"nextCursor":null}`).
- **Verified:** `curl -H 'X-User-Id: seed-user' "localhost:3000/v1/generations?cursor=<above>"` returned `{"error":"internal_error"} [500]`. The api log shows `DatabaseError: date/time field value out of range: "0000-01-01T00:00:00.000Z"` from `PgGenerationRepository.listByUser`.
- **Fix:** reject years below 0001 in `decodeCursor`. Either add `if (createdAt.startsWith('0000')) throw invalid();` or, simpler, require `date.getTime() >= 0`, since no real row predates 1970. Add the case to `test/unit/domain/cursor.test.ts` and to the `invalid_cursor` table in `test/integration/history.test.ts`.

### M4-2 (low, document only): a row whose finalize commits late can be skipped by a client already paging

- **Where:** `src/repo/generation-repository.ts:119–120` (`finalize` sets `created_at = now()`), together with the keyset predicate at `:161`.
- **What's wrong:** `now()` is the start time of the finalize statement, but the row only becomes visible at COMMIT. If two of one user's generations finalize at nearly the same moment (A starts its UPDATE at t1 and B at t2 > t1, but B commits first), a client can page past t1 before A becomes visible. A then lands behind the cursor and is never returned in that traversal.
- **Failure scenario:** rows C (older, visible), A and B (pending). A's UPDATE starts, B's UPDATE starts and commits, and the client fetches `limit=2` and gets [B, C] with the cursor at C. Then A commits with `created_at` between C and B. The next page is empty, so A is missed even though it is older than B, which was shown. The real window is the time from statement start to commit, usually a few milliseconds. It needs the same user to have two generations finishing concurrently while also paging.
- **Verified:** reproduced in `app_test` with raw SQL, stretching A's commit with `BEGIN; UPDATE …; pg_sleep(2); COMMIT`. Page 1 was `B, C`, page 2 after the cursor at C was empty, and a full re-read showed `B, A, C`. I deleted the rows afterwards.
- **Not a breach of the brief:** the brief guarantees that rows sharing a `createdAt` are never lost or repeated, and that holds. **Duplicates are impossible.** A visible row's `(created_at, id)` never changes, because the only `UPDATE` in `src/` is `finalize`, and it is guarded by `status = 'pending'`, while pending rows are never listed. Using the reservation time instead would make the window as long as the provider timeout, so the current choice is the better one.
- **Fix:** no code change. Add a DECISIONS row and an interview note. The paging guarantee covers rows committed before the traversal. A row that succeeds during paging appears at the top on a fresh first page. In a window of a few milliseconds, a concurrent finalize can fall behind an already-passed cursor. It is never shown twice.

## Checked and fine

- **Tie-break and precision:** `(created_at, id) < ($2::timestamptz, $3::uuid)` with `ORDER BY created_at DESC, id DESC` matches the index order. `timestamptz(3)` means no sub-ms values can exist: `DEFAULT now()` and `finalize`'s `now()` are rounded on store. The ISO-`Z` parameter is independent of the DB session `TimeZone` (re-ran with `SET TimeZone='America/St_Johns'`: same plan, same position) and of the process TZ (full suite green under two odd TZs). Postgres orders uuid bytewise, the same as the fake's lowercase-hex string compare.
- **DECISIONS #50 wording:** passing the JS `Date` would also have been exact, because pg serializes it with its local offset. Mutating the code to do that still passed all 71 history tests. The ISO choice is fine; its rationale slightly overstates the risk.
- **nextCursor:** it is `null` when `rows.length <= limit`, including an exactly full last page (unit test). The cursor is built from the last returned row, not the extra row.
- **Validation (curl against :3000):** these all give 400 `invalid_limit`: `limit=99999999999999999999`, `%D9%A5` (Arabic digit), `5%00`, `%zz`, `5%26limit=6`, repeated `limit`. These give 400 `invalid_cursor`: a unicode cursor, garbage, padding, standard base64, a non-uuid id, a repeated cursor. A far-future cursor returns the first page, and another user's cursor only sets a position. Unknown keys (`__proto__`, `constructor`, `limit[]`) are ignored. `limit=05` is accepted as 5 (#47). There are no 500s apart from M4-1.
- **DECISIONS #47–#49** are sound and change nothing the brief or PLAN specifies. An empty `?limit=` → 400 is a stricter reading than "default when absent", which is consistent with #14.
- **EXPLAIN (re-run on `app`, 100,000 seed-user rows, deep cursor = row 90,001):** the prepared statements' parameter types are `{text,bigint}` and `{text,timestamptz,uuid,bigint}`. Custom and `force_generic_plan` plans, first page and deep page, show Limit → Index Scan using `generations_history_idx`, no Sort, `Index Cond: ((user_id = $1) AND (ROW(created_at, id) < ROW($2, $3)))`, and 4–5 buffers (8 for LIMIT 101). docs/EXPLAIN.md is accurate.
- **Resources:** each request reads at most `limit + 1` ≤ 101 rows. Nothing is cached in process memory. The cursor is capped at 200 chars and the limit at 10 chars before parsing.
- **Test strength:** each mutation below was applied, run, and the source then restored (`git diff HEAD` md5 identical before and after):
  - dropping the id tie-break failed 3 tests
  - `<` → `<=` failed 4
  - `id ASC` on the cursor query failed 2
  - a cursor truncated to seconds failed 3
  - the cursor built from `rows[limit]` failed 4
  - `<= limit` → `< limit` failed 1
- **Flakiness:** `npm test` passed 5 times in a row, 271/271 each time.

## Resolution (2026-12-13)

| Finding | Outcome with verification |
|---|---|
| M4-1 (medium): year-0000 cursor → 500 | **Fixed.** `decodeCursor` (`src/domain/cursor.ts`) now also requires `createdAt ≥ 1970-01-01` (no row we store predates it, since rows are stamped by `now()`); the regex already caps the year at 9999, which Postgres accepts. DECISIONS #48 updated. Unit tests: 0000, 0001-01-01, 1969-12-31T23:59:59.999Z, `+010000` and `-000001` rejected; 1970-01-01 and 9999-12-31T23:59:59.999Z accepted. Integration test: a year-0000 cursor → 400 `invalid_cursor`. After `docker compose up -d --build --wait api`, curl: 0000, 0001 and 1969 → 400 `invalid_cursor`; 9999-12-31 → 200 first page; 1970-01-01 → 200 empty. No `DatabaseError` in the api log. |
| M4-2 (low): late-committing finalize can be skipped by a client already paging | **Documented, no code change.** DECISIONS #51 (behaviour, why the brief's guarantee holds and duplicates are impossible, production options: commit-time sequence or a short "settle" lag on the newest page). Added to a "Known gaps (for the README)" list in PLAN.md's M5 block. |
| DECISIONS #50 wording | **Corrected.** The ISO string is kept for explicitness; the row now says a JS `Date` would also have been exact. |

`npm run typecheck` clean; `npm test` 3 runs in a row, 277/277 each.
