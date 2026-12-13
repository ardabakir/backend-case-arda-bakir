# Code review: M5 (delivery)

Reviewed 2026-12-13 against the brief's "Delivery" and "Verification flow" sections, PLAN.md M5, DECISIONS #37, #51–#55 and LATER.md, using the uncommitted M5 changes (README.md, docs/VERIFICATION.md, .gitattributes, PLAN/DECISIONS edits). Every claim was checked against the code and the running compose stack.

## Summary

M5 is close to ready. The README covers every item on the brief's Delivery list. The AI statement matches DECISIONS #55 word for word. A fresh EXPLAIN ANALYZE of the repository's deep-page query on `app`/`seed-user` matches the README's plan exactly: same cursor row, costs, rows=21 and Buffers hit=5. Following the README literally works: `docker compose up -d --build --wait` ends with api healthy and migrate exited 0, `npm ci` succeeds, `npm test` gives 15 files and 277 passed, and `npm run seed` inserts 100,000 rows. A re-run of the verification flow with new users matched VERIFICATION.md. **Word count (DECISIONS #52): 238.** Method: every whitespace-separated token in README.md above the "10 instances" heading, with headings, list dashes and the bash block (including its `bash` tag) counted, and only the SQL and plan code blocks left out. I found two medium wording problems in the known gaps (one of them is factually wrong) and four low items. None needs a code change.

## Findings

### M5-1 (medium): the paging gap reads as a broken requirement
- **Where:** README.md:21, "Paging can skip a generation committed milliseconds late (never duplicates)."
- **What's wrong:** the brief says records "must not be lost or repeated across pages". Without the context in DECISIONS #51, "paging can skip" reads as a plain violation. The missing context: only a client that is already paging can miss the row, a fresh read shows it, and rows that share a `createdAt` are never lost.
- **Why it matters:** a reviewer skimming the known gaps may mark the history requirement as failed. The real gap is a narrow race between commits, not a cursor bug.
- **Verified:** DECISIONS #51 and `finalize` (src/repo/generation-repository.ts:105–115). The step-6 tie test was re-run: 11 rows, 9 distinct `created_at` values, 6 pages, and the paged ids are the same as the single read, in the same order.
- **Fix:** `- A client mid-paging can miss a generation committed a few ms late; \`createdAt\` ties are never lost.`

### M5-2 (medium): "aren't JSON" is false
- **Where:** README.md:22, "Node's HTTP parser errors (headers over 16 KB) aren't JSON." Also DECISIONS #37 ("keep Node's default response").
- **What's wrong:** these responses are JSON, from Fastify's default client-error handler, just not in the app's `{ "error": code }` shape. A 17 KB header returns `431` with `Content-Type: application/json` and `{"error":"Request Header Fields Too Large","message":"Exceeded maximum allowed HTTP header size","statusCode":431}`. A garbage request line and a bad `Content-Length` both return `400 {"error":"Bad Request","message":"Client Error","statusCode":400}`.
- **Why it matters:** a reviewer can disprove the claim with one curl command. A false known gap costs more credibility than the gap itself.
- **Verified:** curl and nc against :3000.
- **Fix:** `- Parser errors (headers over 16 KB) use Fastify's error JSON, not ours.` In DECISIONS #37, change "keep Node's default response" to "keep Fastify's default JSON response (`{error, message, statusCode}`)".
- With the M5-1 and M5-2 fixes, the count is **247** by the same method.

### M5-3 (low): export-ignore has no effect until .gitattributes is committed
- **Where:** .gitattributes, and the packaging step in PLAN.md M5.
- **What's wrong:** `git archive` reads attributes from the tree it archives, not from the working tree. Right now, `git archive HEAD` lists `CLAUDE.md` and `docs/case-study.pdf`. With `--worktree-attributes`, both are left out. README.md and docs/VERIFICATION.md are untracked, so they would also be missing from an archive of HEAD.
- **Why it matters:** if the zip is built before these files are committed, it would ship the assistant's instruction file and the company's PDF, and it would have no README.
- **Verified:** `git check-attr export-ignore` reports `set` for both files. Comparing `git archive HEAD | tar -t` with and without `--worktree-attributes` shows the difference above.
- **Fix:** commit M5 first, then run `git archive --format=zip -o appnation-backend-case.zip HEAD`. Check the result with `unzip -l` (it must list README.md and must not list CLAUDE.md or case-study.pdf).

### M5-4 (low): the AI statement doesn't say the reviews were also done by AI
- **Where:** README.md:61 (the settled wording of DECISIONS #55, flagged only and not reopened).
- **What's wrong:** "independent code reviews after each milestone" could be read as human reviews. The shipped docs show they were separate Claude sessions: DESIGN-REVIEW.md:3 says "Reviewer: Claude", and CODE-REVIEW-M3.md:3 says "independent subagent". The statement also doesn't mention that AI wrote the README and docs. Nothing is hidden, because the docs ship, but the sentence on its own understates the AI's role.
- **Fix (my decision):** "…through independent AI code reviews (separate Claude sessions, in docs/) after each milestone…" This adds 6 tokens, for a total of 253 after M5-1 and M5-2. To stay under 250, either write only "independent AI code reviews" (+1, total 248) or drop `Design docs: [docs/](docs/).` (−3).

### M5-5 (low): small inaccuracies in VERIFICATION.md
- **Where:** docs/VERIFICATION.md:3, :23, :47–52.
- **What's wrong:** (a) The doc says it was "Run … on 2026-12-13", but every `createdAt` is `2026-12-12T23:19Z`. That is the local date; the quota day is the UTC day, which was 2026-12-12. (b) Step 1 sends a bare `merhaba`, so re-running the script within 10 minutes gives `cached:true` on the first request. (c) Step 6's "6 cached hits" relies on step 2 having run less than 10 minutes earlier with the same `$RUN`. Run on its own, step 6 gives 201 then 5 × 429; I reproduced this. (d) The script needs `jq`, and the doc doesn't say so.
- **Fix:** on line 3, write "Run by hand on 2026-12-12 at 23:19 UTC (2026-12-13 local time)". Add one line: "Run the whole script in one go (steps 1 and 6 reuse earlier prompts from the cache; wait 10 minutes or `FLUSHDB` Redis DB 0 before re-running). Needs `jq`."

### M5-6 (low): stale internal wording in the shipped docs
- **Where:** DESIGN-REVIEW.md:3 ("D1/D2 to be discussed later"); CODE-REVIEW-M3.md:74 and :80 (references to CLAUDE.md and to asking for sign-off); LATER.md:3 ("Whatever isn't done goes under 'known gaps' in the README").
- **What's wrong:** D1 and D2 were settled in DECISIONS #52 and #53. CODE-REVIEW-M3 cites CLAUDE.md, which is not in the zip. LATER.md promises a list that the README doesn't contain: of the LATER items, only #5 is listed.
- **Fix:** DESIGN-REVIEW.md:3 → "…D1/D2 settled in DECISIONS #52–53". LATER.md:3 → "None of these were done; only item 5 is a behaviour gap and is listed in the README." CODE-REVIEW-M3 can stay as a historical record, or add "(CLAUDE.md: the assistant's working instructions, not shipped)".

## Checked and fine
- **Versions:** containers run Node v24.24.0, PostgreSQL 17.12 and Redis 7.4.12. package.json has `engines >=24`. Compose uses `postgres:17-alpine` and `redis:7-alpine`.
- **Delivery list:** setup and test steps, versions, time ("About 10–12 hours", DECISIONS #54) and known gaps are all present. The quota explanation is 2 sentences. Index plus EXPLAIN, one technical choice, and the AI statement (identical to #55) are present. The 10-instances answer has 4 bullets, outside the count. The exclusion line matches #52.
- **Quota explanation:** accurate against `reserve()`: advisory lock → expired-lease cleanup → count of non-cached rows today (pending and succeeded) → insert `pending`. `release` deletes the row on 502/504.
- **Technical choice:** accurate: the 30 s lease and expired pending rows deleted on the next reserve.
- **EXPLAIN:** the README query text is the repository's cursor query. Re-run as a prepared statement and as literals, the plan is identical: Index Scan on `generations_history_idx`, the row comparison as an Index Cond, no Sort, rows=21, hit=5.
- **Redis-down answer:** checked in the code (`enableOfflineQueue:false`, `commandTimeout` 200 ms, fail-open get/set). Also checked live: a second instance pointed at a dead Redis started, logged "redis unavailable at startup", and served the same prompt twice, both `cached:false` and both using quota. The quota never touches Redis.
- **Verification flow re-run with new users:** merhaba gave 201 `cached:false` (0.34 s), then MERHABA gave 201 `cached:true` (0.005 s) with quota still 1. Five 201s and then a 429 (0.010 s), then the cached prompt gave 201 `cached:true` with quota still 5. error gave 502 with quota 0. timeout gave 504 in 3.02 s with quota 0. 10 parallel requests gave 5 × 201 and 5 × 429. No pending rows were left. Body over 32 KB of whitespace → 413 `payload_too_large`. A missing header gives 401 `unauthorized`.
- **Zip hygiene:** no `.env`, `node_modules` or `dist` is tracked (all in .gitignore and .dockerignore). Shipped files contain no email address, macOS account name, `/Users/` path, fnm or Homebrew notes. AI use is stated openly throughout DECISIONS #4, the reviews and the README. Note: git history is not in a `git archive` zip. If the repo were shared with `.git`, the commit author emails would ship too, including a local hostname address.

## Resolution (2026-12-13)

| Finding | Resolution |
|---|---|
| M5-1 | Fixed. README.md known gaps now read "A client mid-paging can miss a generation committed a few ms late; `createdAt` ties are never lost." (matches DECISIONS #51). |
| M5-2 | Fixed. Re-checked with curl/nc against :3000: a 17 KB header gives `431`, `Content-Type: application/json`, `{"error":"Request Header Fields Too Large","message":"Exceeded maximum allowed HTTP header size","statusCode":431}`; `printf 'GARBAGE\r\n\r\n' \| nc` gives `400 {"error":"Bad Request","message":"Client Error","statusCode":400}`. README.md now says "Parser errors (headers over 16 KB) use Fastify's error JSON, not ours."; DECISIONS #37 now says Fastify's default JSON response (`{error, message, statusCode}`). |
| M5-3 | No edit now. `export-ignore` only applies once `.gitattributes` is committed; M5 is committed after the second review, then the zip is built with `git archive --format=zip -o appnation-backend-case.zip HEAD` and checked with `unzip -l` (README.md present; CLAUDE.md and case-study.pdf absent). |
| M5-4 | Not changed: the AI statement is my settled wording (DECISIONS #55). Left for my decision. |
| M5-5 | Fixed in docs/VERIFICATION.md: the run is dated 2026-12-12 23:19 UTC (2026-12-13 local); steps 1–2 use `merhaba $RUN` / `MERHABA $RUN`, so a re-run never hits an earlier run's cache; step 6 creates and then re-sends its own prompts (`HISTORY n $RUN`), so it works on its own (checked: 6 × 201, 11 rows, 6 pages, paged == full); the doc states it needs `curl` and `jq` and notes the recorded run used the earlier prompts. |
| M5-6 | Fixed. DESIGN-REVIEW.md:3 says D1/D2 were settled in DECISIONS #52–53. CODE-REVIEW-M3.md no longer cites CLAUDE.md or asks for sign-off ("the working rules required asking…", "either confirm and keep #40"); findings unchanged. LATER.md:3 now says none of the items were built, the file itself is the list of what wasn't done (linked from the README via `docs/`), and only item 5, a behaviour gap, is also in the README's known gaps. |

README word count after the fixes (DECISIONS #52 method: every whitespace token above the "10 instances" heading, headings, list dashes and the whole bash block including both fences; SQL and plan blocks excluded): **248** (247 if the closing fence is not counted, as in the count above).

## Second review (2026-12-13)

An independent second pass over the uncommitted M5 changes, checked against the brief's Delivery section and Verification flow, the first review and its Resolution table, and the running compose stack. M5-1, M5-2, M5-5 and M5-6 are fixed as the table says. M5-3 is still open as expected: `git check-attr` reports `export-ignore: set` for CLAUDE.md and docs/case-study.pdf, and `git archive --worktree-attributes HEAD` leaves both out. M5-4 is left for my decision. The AI statement on README.md:61 matches DECISIONS #55 exactly (checked with `diff`). Every factual claim in README.md that I checked holds against the code and the live system. A 17 KB header gives 431 `application/json` `{"error":"Request Header Fields Too Large",...,"statusCode":431}`. `printf 'GARBAGE\r\n\r\n' | nc localhost 3000` and a bad `Content-Length` both give 400 `{"error":"Bad Request","message":"Client Error","statusCode":400}`, so "Fastify's error JSON, not ours" is accurate. The paging-gap line agrees with DECISIONS #51. `BODY_LIMIT_BYTES` defaults to 32768. `reserve()` does lock → expired-lease cleanup → count of today's non-cached rows → insert `pending`. The README's EXPLAIN cursor has 90,002 of seed-user's 100,000 rows at or before it, so "90,000 rows in" is accurate. `npm test` passes 15 files and 277 tests. I ran the whole VERIFICATION.md script with a fresh `$RUN` (232846), and every documented result came back: 201 `cached:false`/`cached:true` with quota 1; 5 × 201, 429, then cached 201 with quota 5; 502 with quota 0; 504 in 3.01 s with quota 0; 5 × 201 + 5 × 429; and for step 6, 6 × 201, 11 rows, 8 distinct `created_at`, 6 pages, paged == full. Step 6 alone also works (11 rows, 10 distinct, 6 pages, paged == full). Step 2 alone does not work, which is M5R-1. **Word count (DECISIONS #52): 248.** Method: a script took every whitespace-separated token above the "10 instances" heading and counted the title, all headings, the exclusion line, list dashes and the whole bash block with both fences (` ```bash ` and ` ``` `). Only the SQL block and the unlabelled EXPLAIN-output block were dropped. Adding "AI" to the AI statement would make it 249, which is still ≤ 250. There is room for 2 more words in total. I found no personal info, no `/Users/` path, no fnm or Homebrew notes and no account names in the shipped files. No shipped doc links to CLAUDE.md or case-study.pdf. PLAN.md:6 names the PDF as not shipped, and CODE-REVIEW-M0.md:3 mentions it only as plain text.

### M5R-1 (medium): VERIFICATION.md says every step runs on its own, but step 2 doesn't
- **Where:** docs/VERIFICATION.md:5 ("Every step can also be run on its own…") and :32 (`post $U "merhaba $RUN"   # cached by step 1`).
- **What's wrong:** the last request of step 2 depends on step 1 having cached `merhaba $RUN` with the *same* `$RUN`. If step 2 is run on its own (header lines + step 2 only), `$RUN` is new and the prompt is not cached. The user is already out of quota, so the result is `429 quota_exceeded` and not the documented `201 cached:true`. A reader who tries step 2 by itself, as line 5 invites, sees what looks like a failure of the brief's flow ("a prompt that was previously cached → 201, cached: true").
- **Verified:** I ran the header lines + step 2 alone. The output was 5 × 201, then 429, then `{"error":"quota_exceeded"} -> HTTP 429`, with quota used 5.
- **Suggested fix:** make step 2 self-contained by re-sending one of its own (now cached) prompts. Change line 32 to:
  `post $U "PROMPT 1 $RUN";  echo "quota used: $(used $U)"   # cached by this step's first request`
  Line 5's note ("The run recorded below used an earlier version of steps 1, 2 and 6") already covers the recorded `merhaba`. If you would rather keep `merhaba`, change line 5 to "Steps 1 and 3–6 can also be run on their own…; step 2's last request re-sends step 1's prompt, so run step 1 first."

### M5R-2 (low): the script's other requirements aren't listed
- **Where:** docs/VERIFICATION.md:5 ("The script needs `curl` and `jq`.") and :57–58.
- **What's wrong:** the `used` helper and step 6 call `docker compose exec`, so the script only works from the repository root (or with `COMPOSE_FILE` set). Step 6 also writes `full.txt` and `paged.txt` into the current folder. Run from the repo root, they are left behind as untracked files, and .gitignore doesn't cover them. They would not reach a `git archive HEAD` zip, but they would make the working tree dirty before the commit.
- **Verified:** I ran the script from a scratch folder, and it worked only after exporting `COMPOSE_FILE=<repo>/docker-compose.yml`. Both files were created in the current folder.
- **Suggested fix:** line 5 → "The script needs `curl`, `jq` and the running compose stack; run it from the repository root (it reads quota with `docker compose exec`). Step 6 writes `full.txt` and `paged.txt` to the current folder; delete them afterwards."

### M5R-3 (low): a link in this file resolves to the wrong place
- **Where:** docs/CODE-REVIEW-M5.md:36 (`"Design docs: [docs/](docs/)."`, in M5-4's fix).
- **What's wrong:** the README's link text is quoted as live Markdown, so inside `docs/` it renders as a link to `docs/docs/`, which does not exist. This file ships in the zip.
- **Verified:** I resolved every relative link in README.md and docs/*.md. This is the only one that is broken.
- **Suggested fix:** put it in backticks: ``drop `Design docs: [docs/](docs/).` (−3)``.

### Resolution of the second review (2026-12-13)

| Finding | Outcome |
|---|---|
| M5R-1 | Fixed. Step 2's last request re-sends `PROMPT 1 $RUN`, which step 2's own first request cached (the cache key is case-insensitive). Step 2 run on its own with a fresh `$RUN`: 5 × 201, 6th → 429, then 201 `cached:true`. |
| M5R-2 | Fixed. The prerequisites line now names the running compose stack and running from the repository root. Step 6 writes `full.txt` and `paged.txt` to a `mktemp -d` folder and removes it at the end. |
| M5R-3 | Fixed. The quoted README text in M5-4's fix is in backticks, so it no longer renders as a broken link. |
