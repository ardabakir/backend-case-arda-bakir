# Security review (HEAD b805771)

An independent security pass over `src/`, `migrations/`, `db/`, the Dockerfile, compose and the dependency tree, done against the running stack on 2026-12-13. Every finding below was reproduced or traced to a source line.

**Summary.** The application code is in good shape. All SQL uses parameters, Redis keys are hashes, the cursor is strictly decoded and can't reach another user's rows, error bodies never leak internals, logs hold no prompt text, and `npm audit` is clean. There is **one real code vulnerability**. **S-1:** NFC normalization runs on the full, unbounded-length prompt *before* the length check. NFC is quadratic on a long run of combining marks, so one 32 KB request blocks the event loop for about 100 ms and 20 parallel requests stall every other request for about 1.6 s. Fix this one. **S-2:** compose publishes Postgres (a superuser, `app/app`) and a password-less Redis on all interfaces. I wrote a poisoned cache entry from the LAN IP and the API served it to another user. Binding to 127.0.0.1 is a two-line fix. **S-3:** the server has no request or connection timeout, so slow-body connections are never closed. The remaining findings are trade-offs that the brief puts out of scope (no auth, no rate limit) or are informational. Each comes with a sentence to defend it.

## Findings

### S-1 Quadratic NFC normalization before the length check (event-loop DoS): **medium**, FIX
- **Where:** `src/domain/prompt.ts:23-24` (`prompt.normalize('NFC')` runs before any length check); `src/service/generation-service.ts:44`.
- **Issue:** the only size bound before NFC is `BODY_LIMIT_BYTES` (32 KB). That fits about 16,000 combining marks (2 UTF-8 bytes each). Canonical reordering inside NFC is O(n²) in the length of a run of non-starters. The 2,000-character limit is checked only *after* the normalization.
- **Attack:** any client (any `X-User-Id` value works) POSTs `{"prompt":"a" + 16,000 alternating U+0345/U+0301/U+0323/U+0334}`. The request is rejected with 400, but only after it has held the single JS thread. No quota is used and nothing is stored.
- **Verified:** `normalize('NFC')` takes 2 ms at 2,000 marks, 38 ms at 8,000 and 150 ms at 16,000 (quadratic). Plain ASCII and whitespace inputs of the same size take <1 ms. Over HTTP, one 32,614-byte request took 105 ms and a concurrent `/health` waited 105 ms. During 20 parallel copies `/health` took **1.59 s**. 20 parallel plain 32 KB prompts left `/health` at 1.7 ms. The `\s+` regex and `trim` are linear (0.15 ms on 32 KB of whitespace).
- **FIX:** bound the input linearly before NFC, in `validatePrompt` right after the NUL check:
  ```ts
  // NFC can merge at most 4 code points into 1 (the longest canonical decomposition, e.g. U+1F82),
  // so more than 4 × maxChars code points can never pass. Checked first, because NFC is
  // quadratic on long runs of combining marks.
  if (prompt.length > maxChars * 8 || [...prompt].length > maxChars * 4) throw new AppError('invalid_prompt');
  ```
  This keeps the NFC-based length rule unchanged (DECISIONS #16) and cuts the worst case to about 38 ms. Add a unit test with 16,000 combining marks that expects `invalid_prompt`. For a stronger bound, also reject runs of more than 30 combining marks (`/\p{M}{31}/u`, Unicode's "Stream-Safe Text Format", UAX #15). Every keyboard's real input passes it, and the worst case drops to a few ms. Log the choice in DECISIONS.md.

### S-2 Postgres and Redis published on every interface; Redis has no password; the app's DB role is a superuser: **medium (for the delivered compose), DEFEND for production**, FIX in compose
- **Where:** `docker-compose.yml:15-16`, `:31-32`; credentials at `:5`, `:12-14`.
- **Issue:** `"5432:5432"` and `"6379:6379"` bind to 0.0.0.0 and [::]. The Redis image runs with `protected-mode no` and no `requirepass`, and `maxmemory` is 0. `POSTGRES_USER: app` creates a **superuser** (`rolsuper = t`), and the API connects as that role.
- **Attack:** anyone on the same Wi-Fi as a reviewer's laptop can (a) `SET gen:v1:<sha256(prompt)>` to inject arbitrary "AI results", which are served with `cached:true` to every user and saved into their history; or (b) log into Postgres as a superuser with `app/app`. A superuser can read and alter all history and, through `COPY ... TO PROGRAM`, run commands in the DB container.
- **Verified:** from the host's LAN address (192.168.60.134), `PING` to 6379 returned `+PONG`. 5432 accepted the TCP connection. I `SET` a poisoned entry for a unique prompt via the LAN IP. `POST` from another user then returned `"result":"ATTACKER TEXT: visit evil.example","cached":true` (the key was deleted afterwards). `SELECT rolsuper FROM pg_roles WHERE rolname='app'` returned `t`.
- **FIX (compose only, tests keep working because they use `localhost`):** `- "127.0.0.1:5432:5432"` and `- "127.0.0.1:6379:6379"`. Optionally add `command: ["redis-server", "--maxmemory", "256mb", "--maxmemory-policy", "allkeys-lru"]` so an attacker can't grow Redis without bound (S-6).
- **DEFEND (credentials and superuser):** "`app/app` and the superuser are local-dev defaults so `docker compose up` works with no setup. In production the credentials come from a secret store, the API uses a least-privilege role with only DML on `generations` (migrations run as a separate owner role), and Redis is a managed instance in a private subnet with AUTH and TLS." Put this in the README known gaps or the `docker-compose.yml` header comment.

### S-3 No request or connection timeout: slow-body connections are held open: **low**, FIX
- **Where:** `src/app.ts:27-44`. Fastify 5's defaults are `requestTimeout: 0` and `connectionTimeout: 0` (`node_modules/fastify/lib/config-validator.js`), and the code doesn't override them.
- **Issue and attack:** a client sends headers with `Content-Length: 30000` and then trickles the body (or stops sending). Node's `headersTimeout` (60 s) only covers the headers, and nothing limits the body phase, so each such socket stays open. Thousands of them exhaust file descriptors and memory ("slowloris" / "slow POST").
- **Verified:** I opened three raw sockets to :3000. The one that stopped partway through the headers got `408` and was closed at 87 s (`headersTimeout` 60 s plus the 30 s check interval). The one that sent full headers and then went **idle mid-body**, and the one that **trickled 1 byte every 10 s**, were both still open at **130 s**, when I closed them myself.
- **FIX:** in `buildApp`'s Fastify options, add `requestTimeout: 30_000` (the time to receive the whole request; handler time doesn't count) and optionally `connectionTimeout: 75_000` (above keep-alive's 72 s, so the ALB note in PLAN §11 still holds). **DEFEND alternative:** "Behind an ALB, the load balancer buffers and times out slow clients. I'd still set `requestTimeout` because the API is also exposed directly in compose."

### S-4 Trust-on-header identity: quota bypass and impersonation: **info (by the brief)**, DEFEND
- **Where:** `src/http/auth.ts:20-23`.
- **Issue:** any client can be any user, and a new `X-User-Id` value gives a new daily quota, so the 5-per-day quota limits honest clients only. The duplicate-header case is a related detail: Node joins two `X-User-Id` headers as `"a, b"`, which is accepted as the user `a, b` (verified: the row's `user_id` was `secrev-a, secrev-b`). Non-ASCII bytes are read as latin1 (`secrev-ü` is stored as `secrev-Ã¼`). The mapping is deterministic and one-to-one, so no two users collide.
- **DEFEND:** "The brief puts authentication out of scope and names X-User-Id as the identity. In production the header would be set by an auth gateway from a verified token, and the gateway must overwrite any client-supplied value." Optional cheap hardening: reject `request.raw.headersDistinct['x-user-id']?.length !== 1` with 400 `invalid_user_id`. That makes a proxy that appends instead of replacing the header fail loudly. Document it in the README known gaps ("identity is trusted from the header").

### S-5 Unbounded write volume through free cache hits (and no rate limit): **low**, DEFEND
- **Where:** `src/service/generation-service.ts:50-51`.
- **Issue:** a cache hit costs no quota (the brief requires this) but always inserts a history row. One user can loop on any cached prompt and write rows with no limit. Each row holds the prompt, the normalized prompt and the result, at most about 2,000 code points each. Provider errors and timeouts also don't count (brief), so with a real LLM a user could make unlimited *failing* calls, at most 5 in flight per user because pending rows count.
- **Verified:** a user who already had 5 × 201 and a 429 sent 30 more cached POSTs and got 30 × 201. The user now has 35 rows, 30 of them cached.
- **DEFEND:** "This is exactly the behaviour the brief specifies (cached results don't count, and are saved to history), and IP rate limiting is out of scope. In production a per-user and per-IP rate limit (WAF or Redis token bucket) covers every request, cached or not, plus a history retention policy." Add it to the README known gaps.

### S-6 Shared cache as a cross-user oracle; Redis growth: **low**, DEFEND
- **Where:** `src/domain/prompt.ts:34-41`, `src/service/generation-service.ts:50-51`.
- **Issue:** user B can submit a guessed prompt. `cached:true` (and a fast response instead of about 300 ms) tells B that *someone* sent that normalized prompt in the last 10 minutes. It doesn't reveal who, and hits cost B no quota. B learns nothing beyond the result B asked for, and the response's `prompt` is always B's own. For Redis growth: each new entry costs one quota slot, but user IDs are free (S-4), and keys expire after 600 s with no `maxmemory` (S-2).
- **DEFEND:** "The brief requires one cache shared across all users and the `cached` flag, so membership disclosure is inherent. It only applies to exact normalized-prompt matches within the 10-minute window. For sensitive prompts I'd scope the cache per tenant, or exclude prompts that contain personal data from caching." For growth: the TTL bounds it to (rate × 600 s), and `maxmemory` + LRU caps it (S-2 FIX).

### S-7 Floating image tags and install scripts: **info**, DEFEND
- **Where:** `Dockerfile:2,11`, `docker-compose.yml:10,30`. `node:24-alpine`, `postgres:17-alpine` and `redis:7-alpine` are moving tags, not digests.
- **Verified:** `npm audit` and `npm audit --omit=dev` report **0 vulnerabilities**. All 205 lockfile packages resolve to registry.npmjs.org with `integrity` hashes. The only install scripts are `esbuild` and `fsevents`, both dev-only, and the runtime stage runs `npm ci --omit=dev`, so neither ends up in the runtime image.
- **DEFEND:** "Major-version tags keep the case runnable and pick up security patches. For production I'd pin by digest (`node:24-alpine@sha256:…`) and let Renovate or Dependabot bump them."

### S-8 Personal data in git metadata: **info**, DEFEND or clean before pushing
- **Where:** git history. Commit author fields contain a personal email address and a machine hostname, and `CLAUDE.md` (in history) names a local account.
- **Verified:** `git log --format=%ae`, `git grep`. The `git archive` zip (DECISIONS #53) leaves out `.git`, `CLAUDE.md` and the PDF, and no shipped file contains `/Users/`, account names or emails.
- **DEFEND:** "Delivered as a `git archive` zip, so no history is shipped." If the repo is pushed instead, set `user.email` and consider squashing first.

## Checked and safe
- **SQL injection:** every query uses `$n` (`generation-repository.ts:37-166`). `set_config('lock_timeout', $1, true)` and `pg_advisory_xact_lock(hashtextextended($1, 0))` are parameterized, the lock timeout value is a validated int from config, `make_interval(secs => $4)` is parameterized, and the literals in SQL are constants. `db/seed.sql` uses a psql `:'seed_user'` quoted variable with a constant value, and the migration has no dynamic SQL.
- **Redis key injection:** the key is `gen:v1:` + hex SHA-256, with no user text. A cache value is used only if it is JSON with a string `result`. SHA-256 collisions are not practical.
- **Prototype pollution:** a body with `__proto__` or `constructor.prototype` gives 400 (verified). Extra body fields are ignored (the `userId` and `admin` fields were not used). Query `?__proto__=1&constructor=2` gives a normal 200. In the cursor's `JSON.parse`, `__proto__` becomes an own key, and exactly two keys plus a canonical re-encode are required.
- **ReDoS:** every regex is anchored with no nested quantifiers (`BASE64URL`, `ISO_MS`, `UUID`, `^\d+$`, the SQLSTATE and pool-message patterns). The cursor's length is capped at 200 before any regex (10,000 bad decodes took 88 ms in total). `\s+` normalization is linear.
- **Parsing limits:** a 40 KB body (also sent chunked) gives 413. Headers over 16 KB give 431 (Node's `maxHeaderSize`). `[` nested 32,000 deep and 3,000 nested objects give 400 in under 10 ms. `limit=99999999999999999999` gives `invalid_limit` (10-digit cap), and a repeated `limit` gives `invalid_limit`. `text/plain` gives `invalid_body` and XML gives 415.
- **Unicode:** a lone surrogate (`isWellFormed`) and NUL both give 400. Invalid raw UTF-8 becomes U+FFFD (stored safely). Turkish `İ`, zero-width characters and RTL overrides are stored as given and returned as JSON. They aren't interpreted anywhere (no HTML).
- **IDOR and cursors:** both queries filter `user_id = $1` from the header. User A's cursor sent by user B returned `{"items":[],"nextCursor":null}`. A cursor only carries a position (DECISIONS #48), and the UUID and timestamp are validated before the SQL runs.
- **Auth coverage:** both `/v1/generations` routes use the `onRequest` hook (it runs before the body is parsed). HEAD gives 401. Only `/health` is open. Unknown routes, OPTIONS and TRACE give 404. A whitespace-only header gives 401, 256 characters give 400, and control characters or DEL give 400 from Node's parser.
- **Information leakage:** error bodies are always `{error:code}`. The 500 body is `internal_error`. Response headers carry no `x-powered-by` or server banner. Parser errors (431, 400) use Fastify's generic JSON without details. Responses don't vary by whether another user exists.
- **Logs:** pino writes JSON, so newlines and ANSI codes are escaped. Prompts are never logged. An invalid JSON body logs Fastify's generic message, not the body (verified: the secret in my probe did not appear). `X-User-Id` is logged only on `reservation_expired`. Cache warnings log the key hash. The pool error log strips `err.client` (and the password is non-enumerable anyway). `requestIdHeader` is off, so clients can't inject request IDs.
- **Resource bounds:** no in-process maps or queues. The Redis offline queue is off and commands time out after 200 ms. The pool has `max: 5`, a 2 s connect timeout and a 5 s query timeout. The advisory lock is held for milliseconds, never during the provider call, and has a 2 s `lock_timeout`. Each provider call has its own `AbortSignal.timeout`. Pending rows cap a user's in-flight calls at 5.
- **Container:** the runtime image runs as `node` (uid 1000), and `/app/dist` and `node_modules` are root-owned, so the process can't modify its own code (`touch` was denied). `.dockerignore` excludes `.env`, `.git`, `test` and `docs`, and no secrets are baked into the image. Node runs as PID 1 with signal handling.
- **CSRF/CORS:** there are no cookies and no CORS headers. A cross-origin browser request with `X-User-Id` needs a preflight, which gets 404, so browsers block it.

## Resolution (2026-12-13)

| Finding | FIX/DEFEND | Outcome |
|---|---|---|
| S-1 Quadratic NFC before the length check | FIX | `validatePrompt` rejects more than 4 × `PROMPT_MAX_CHARS` code points before NFC. This is provably safe: \|x\| ≤ \|NFD(NFC(x))\| ≤ 4 × \|NFC(x)\|, and the longest canonical decomposition is 4, checked over all code points. The user-visible length rule is unchanged. 20 parallel 32 KB combining-mark bodies: `/health` went from **1.71 s** before to **~6 ms** after (one attack request: 128 ms → 26–34 ms in the container). The residual worst case just under the bound (8,000 marks), as corrected by the re-review (RR-1): `/health` 535–645 ms with 20 in parallel (not 438 ms), and ~34 req/s of such prompts saturates one instance. The Stream-Safe rule (> 30 marks) was not added, by my decision: it would reject text with 31+ consecutive marks, which the plan accepts. The README known gaps state the residual. Unit tests cover the bound (40 → 10 code points valid, 41 rejected, attack rejected without calling `normalize`, max-length emoji prompt unaffected). DECISIONS #59 |
| S-2 Postgres/Redis on all interfaces | FIX + DEFEND | Ports are bound to `127.0.0.1`. Redis now runs with `--maxmemory 128mb --maxmemory-policy allkeys-lru`. Containers were recreated with `up -d --wait` and the data was kept (100,390 rows). From the LAN IP 192.168.60.134, 6379 and 5432 were open before and are refused after. `npm test` from the host passes. Credentials and the superuser are defended as local-dev defaults. DECISIONS #60 |
| S-3 No request timeout | FIX | `requestTimeout: 30_000`, plus Node's `headersTimeout` set to 30 s, because Fastify sets the request timeout after creating the server. A body idle mid-way and a 1 B / 5 s trickle were both open past 130 s before. With only `requestTimeout` they got 408 and closed at 74 s; with both settings they closed at **54.6 s** (Node checks every 30 s). A keep-alive connection is still reused after 40 s idle. Unit test. DECISIONS #61 |
| S-4 Trust-on-header identity | FIX (duplicates) + DEFEND | A repeated `X-User-Id` header line gets 400 `invalid_user_id` (checked through `rawHeaders`). Live: two header lines → 400, one → 201. A single `X-User-Id: a, b` value is still accepted as an opaque user id (RR-3); identity is trust-on-header by the brief. Unit tests. Header identity is defended (auth is out of scope by the brief). DECISIONS #62 |
| S-5 Free cache-hit writes, no rate limit | DEFEND | Brief behaviour; rate limiting is out of scope. DECISIONS #64 |
| S-6 Shared-cache oracle | DEFEND | Mandated by the brief. Growth is capped by the TTL and the S-2 `maxmemory`. DECISIONS #65 |
| S-7 Floating image tags | DEFEND | Production would pin digests. DECISIONS #66 |
| S-8 Git metadata | DEFEND | The `git archive` zip ships no history. DECISIONS #67 |

## Re-review (2026-12-13)

**Summary.** I re-checked all seven fixes (F-1, F-2, F-3, S-1, S-2, S-3, S-4) against the rebuilt compose stack (`up -d --build --wait api` on the current working tree). Each one works as its resolution row says. There are no regressions: `npm test` passed 5 runs out of 5 (292/292), `tsc` is clean, the brief's verification flow behaves as before, and the new timeouts don't touch handler time (slow prompt 201 at 2.02 s, timeout prompt 504 at 3.02 s). The one material point is S-1. The 4 × `PROMPT_MAX_CHARS` bound is correct and makes the attack about 4× cheaper, but it doesn't remove it. The worst input that now passes the bound still blocks the event loop for 26–34 ms per request in the container. One client sending about 31 requests a second (about 1 MB/s) keeps an instance's event loop at 100%, and 20 parallel requests delay `/health` by 535–645 ms, not the 438 ms reported. A linear check that rejects runs of more than 30 combining marks removes the cost (measured below), but it changes which prompts are accepted, so it is my decision. The other findings are documentation overclaims: the shutdown-time rule (RR-2) and the duplicate-header defense (RR-3). The README is at 249 words by the DECISIONS #52 rule, and its Redis-down answer is accurate after F-1.

### Fixes re-verified

| Fix | Re-run | Result |
|---|---|---|
| F-1 hung Redis | Real `createRedisClient` (compiled from `src/` into a scratch directory) against `docker compose pause redis`, 1,000 GET/s for 5 s | `commandQueue` was 400 at 0.5 s and 900 at 1.0 s, then **0–4 from 1.5 s on** (status `connect`/`reconnecting`). All 4,900 GETs were rejected; for the last 1,000 the failure came after a p50 of 1.2 ms. After unpause: `ready` in 0.1 s, GET returned the value, queue 0. Live: 40 POSTs (20 in parallel) with Redis paused → 40 × 201, max 0.76 s, `/health` 2 ms. After unpause, the same prompt twice gave `cached:false` then `cached:true`. `socketTimeout` is armed only while replies are pending (`ioredis/built/Redis.js:543-545,680-693`), so an idle connection is never dropped. **Works.** |
| F-2 client abort | `nc` with `Content-Length: 100` that half-closes after 10 bytes | Logged `level 30, code invalid_body, reason aborted` (before the fix: level 50 `service_busy`). 413, 415, broken-JSON 400 and `__proto__` 400 are unchanged. **Works.** |
| F-3 config rules | Defaults (the running API), the integration override `PROVIDER_TIMEOUT_MS=100`, and the unit boundary tests | The defaults (12 s ≤ 30 s lease; 7 s < 9 s) and all test configs load. **Works**, but the shutdown claim built on it is too strong (RR-2). |
| S-1 NFC | See the measurements below | The bound is correct. I checked the proof's premise over every code point with Node 24.24's ICU (Unicode 17.0, the same in the container): the longest NFD is 4 code points (36 code points, e.g. U+1F82). **Works as described, but a residual remains (RR-1).** |
| S-2 exposure | `nc -z` from LAN IP 192.168.60.134 and from 127.0.0.1 | LAN: 5432 and 6379 **refused**, and 3000 open (intended). 127.0.0.1: all open, and `PING` → `+PONG`. Redis `maxmemory 134217728`, `allkeys-lru`. 100,597 rows kept. **Works.** |
| S-3 slow body | Raw sockets: stall mid-body, 1 B every 5 s, stall mid-headers, idle keep-alive | All three slow requests got **408 and were closed at 31.9 s**. The idle keep-alive closed at 73.5 s (keepAliveTimeout 72 s), and a keep-alive connection idle for 45 s was reused (2 × 200). **Works.** |
| S-4 duplicate header | curl with two `X-User-Id` lines (different values, the same value, different case, an empty one plus a value), on POST and GET | All gave 400 `invalid_user_id`. A single header gives 201, and a lone empty one gives 401. **Works** for separate header lines (see RR-3). |

### Regression checks
- `npm run typecheck` is clean. `npm test` passed 5/5 runs, 17 files and 292 tests each.
- Live flow with fresh users: `merhaba N` 201 `cached:false` (0.33 s), then `  MERHABA   N ` `cached:true` (7 ms). 4 more → 201, the 6th → **429**, and `MERHABA N` after the 429 → 201 `cached:true`. `error deneme` → **502** (0.32 s), `timeout deneme` → **504 at 3.02 s**, `slow deneme N` → **201 at 2.02 s**. 10 parallel → **5 × 201, 5 × 429**. History returned newest first.
- `requestTimeout`/`headersTimeout` count only the time to receive the request, so the 2 s and 3 s handler paths above are unaffected.
- The F-2 reordering in `toErrorCode` maps every Fastify 4xx to `invalid_body`. The specific codes (413, 415, invalid JSON) are matched earlier in the switch, so they still map as before (verified live).
- `npm audit --omit=dev`: 0 vulnerabilities.
- `git diff HEAD` was byte-identical before and after this re-review (md5 `36f9b8d6…`). All experiments ran on a scratch build outside the repo.

### S-1 measurements

The worst inputs that still pass the pre-NFC bound are `'a'` + 7,999 non-starters cycling through several different combining classes. Astral marks U+1D167/U+1E000 give 32,010 bytes, just under the body limit. Hebrew points U+05B0–U+05BC give 16,012 bytes.

| Measurement | Container (production image) | Host scratch build, current code | Host scratch build + run cap |
|---|---|---|---|
| `normalize('NFC')` alone, 8,000 code points | 21–32 ms | 38–40 ms | not reached |
| `validatePrompt`, 8,000 code points | n/a | 40.5 ms | **0.4 ms** |
| One attack request over HTTP; concurrent `/health` | 28–34 ms; `/health` 25–32 ms | 42 ms; 39–41 ms | **1.3 ms; 0 ms** |
| 20 parallel attack requests: `/health` max | **535 ms (Hebrew), 645 ms (astral)** | 800–813 ms | **6–8 ms** |
| Sustained, 16 connections, 5 s | **34 rps saturates the loop**: `/health` p50 429 ms, max 906 ms | 27.6 rps; `/health` p50 558 ms, max 1,159 ms | 2,331 rps (all 400 in about 1 ms); `/health` p50 5.9 ms, max 15.9 ms |
| Baseline: 20 parallel plain 8,000-character invalid prompts | `/health` 1–5 ms | 0.5–3 ms | same |
| Just over the bound (8,001 code points), 20 parallel | `/health` 5–10 ms | n/a | n/a |

Verdict: **a real, low-severity DoS remains.** It needs no quota and works with any `X-User-Id`. Each request costs about 100× a normal 400, so one client at about 1 MB/s holds one instance's event loop at 100%. The ALB spreads that over instances but doesn't remove it, and rate limiting is out of scope by the brief.

Options evaluated:
1. **Run cap (UAX #15 Stream-Safe, approximated): recommended.** Before NFC, reject a prompt that has a run of more than 30 code points in `\p{M}`. NFC is quadratic only in runs of non-starters (ccc ≠ 0). JS can't read ccc, but I checked every code point: all **971** NFC non-starters are in `\p{M}`. So `\p{M}` covers every run that can be reordered. It is stricter than UAX #15, because it also counts 1,517 marks that are starters, such as U+FE0F and Indic spacing vowel signs. What it would reject: only text with 31 or more consecutive marks, which in practice is "Zalgo" text and deliberately stacked diacritics. Real scripts stay far below that. Polytonic Greek NFD has at most 3 marks per letter, Vietnamese 2, and Hebrew with cantillation about 4. Tibetan stacks, Devanagari clusters and emoji sequences are all well under 30 (keycap: 2 marks; ZWJ, skin tone and tag sequences are not marks). Implementation: use `for (const m of prompt.matchAll(/\p{M}+/gu)) if (m[0].length > 30 && [...m[0]].length > 30) throw new AppError('invalid_prompt');`, which takes 0.2–0.3 ms on 8,000 code points. Don't use `/\p{M}{31}/u.test()`: it backtracks to 2–4 ms on runs of exactly 30. Keep the 4× bound as well. This changes accepted input (PLAN section 10, DECISIONS #16/#59), so it needs my approval and a DECISIONS entry. Add a unit test with 31 marks rejected, 30 accepted, and the 8,000-mark attack rejected without calling `normalize`.
2. **A lower pre-NFC bound (for example 2 × `PROMPT_MAX_CHARS`):** this only scales the cost down (4,000 marks: NFC 7.7 ms in the container, so 20 parallel ≈ 150 ms). It does reject realistic text the current rule accepts: decomposed (NFD) Korean is up to 3 code points per syllable and NFD Vietnamese up to 3 per letter, so such prompts over about 1,334 characters would fail. That's worse on both counts.
3. **A lower `BODY_LIMIT_BYTES`:** this doesn't help. 8,000 BMP marks are only 16 KB, and the limit is sized for 12-byte escapes (PLAN section 9).
4. **NFC in a worker thread, or a per-IP rate limit:** this moves or caps the cost rather than removing it. A rate limit is out of scope by the brief, and a worker is heavy for this case.
5. **Keep the code and defend it:** this is acceptable only if I reject option 1. In that case, correct the numbers in DECISIONS #59 and in the resolution table (438 ms → 535–645 ms in the container; one request 26–34 ms, not 37 ms), and say plainly that one client at about 30 rps saturates one instance.

### Findings

#### RR-1 Residual NFC cost under the 4× bound (S-1 follow-up): **low**
- **Where:** `src/domain/prompt.ts:31-38` (the bound, then `normalize('NFC')`); DECISIONS #59 and the S-1 resolution row (the numbers).
- **Issue:** the bound allows 8,000 code points, and NFC on 8,000 non-starters is still quadratic: 26–34 ms per request in the container, versus about 0.3 ms for a plain 400. The documented residual (438 ms with 20 in parallel) is lower than what I measure (535–645 ms). The DECISIONS row says only that the Stream-Safe rule "would reject prompts the current rule accepts", without saying which ones (only runs of 31 or more marks).
- **Verified:** the measurements table above, in the container and on a host scratch build of the current `src/`, five rounds each.
- **Fix:** option 1 above, with my approval. Otherwise, option 5 (correct the numbers and state the residual).

#### RR-2 "Longest request fits the 9 s shutdown" is overstated: **low**
- **Where:** `src/config.ts:115-131`; `docker-compose.yml:80-81` ("config.ts keeps it under the 9 s shutdown timeout"); `docs/PLAN.md:313`; DECISIONS #58 ("Defaults: 7 s < 9 s").
- **Issue:** `longestRequestMs` = lock wait + finalize pool wait + provider. A request can also wait for a pool connection *before* the reserve transaction (`pool.connect()`, `src/repo/generation-repository.ts:55`, up to `DB_CONNECTION_TIMEOUT_MS`). It can also spend up to 2 × 200 ms on the Redis GET/SET and some time on the queries themselves. With the defaults the worst case is 2 + 2 + 3 + 2 + 0.4 s ≈ 9.4 s plus query time, which is over the 9 s exit timer. The lease rule is still correct, because the lease starts at `now()` inside the transaction, after that pool wait.
- **Verified:** by tracing the code path (`generation-service.ts:50-71`, `generation-repository.ts:55`, `pool.ts:31-32`). I did not reproduce it live, because that needs a saturated pool at the moment of SIGTERM.
- **Impact:** only during a shutdown under pool saturation. Such a request is cut off by `process.exit(1)`, and its pending row expires through the lease (30 s). No quota is overcounted.
- **Fix:** wording only. Adding the missing terms to the rule would make the defaults (≈ 9.4 s) fail it. For example: "covers the lock wait, the provider and the finalize's pool wait; a request that also queued for a pool connection before reserving can exceed it under saturation, and its reservation then expires through the lease."

#### RR-3 The S-4 defense overstates what the duplicate check catches: **info**
- **Where:** `src/http/auth.ts:22-25`; DECISIONS #62 ("a gateway that appends instead of replacing fail[s] loudly"); the same sentence in the S-4 resolution row.
- **Issue:** the check counts separate header *lines*. A proxy that appends to the existing value on the same line sends `X-User-Id: a, b`, which is still accepted as the user `a, b`.
- **Verified:** live, a single `X-User-Id: rra-N, rrb-N` header gave **201**, while the same two values on separate lines gave 400.
- **Fix:** reword to "a gateway that adds a second X-User-Id header line fails loudly". Rejecting a comma in the value would also cover this case, but it changes which IDs are accepted, so it shouldn't be done without my sign-off.

#### Not findings (checked)
- **DEFEND entries #56–#57, #60–#61, #63–#67:** accurate as written. #56: the resend-queue window and fail-fast reconnect match the measurements. #60: the LAN refusal and `allkeys-lru` are verified, and every DB-0 key is a TTL'd `gen:v1:` entry. #61: the "30–60 s" range holds; I measured 31.9 s and the fixer 54.6 s, which depends on where Node's 30 s check falls. #63: an expired pending row is outside the quota count and the history index. #66: `npm audit` is clean.
- **README:** **249 words** by the DECISIONS #52 rule, counting every whitespace token outside the two EXPLAIN blocks and the "10 instances" section, the bash fences included. The committed version had 248. The Redis answer is accurate after F-1: no offline queue, 200 ms command timeout, 1 s socket timeout, at most 2 × 200 ms per request during a hang, then fail-fast, and caching resumes after unpause. All verified live. "Nothing queues up in memory" is true for new commands. The commands from the first second of a hang stay in ioredis's resend queue until Redis answers, as DECISIONS #56 says.

### Resolution of the re-review (2026-12-13)

| Finding | FIX/DEFEND | Outcome |
|---|---|---|
| RR-1 Residual NFC cost under the 4× bound | DEFEND (my decision) | Code unchanged; the run cap was not added. The numbers are corrected in DECISIONS #59 and the S-1 row (one worst-case request 26–34 ms; 20 in parallel delay `/health` 535–645 ms; ~34 req/s saturates one instance). The README known gaps state it. Interview: the 4× bound limits it; the fix is rejecting runs of 31+ combining marks before NFC (UAX #15 Stream-Safe); production adds per-user and per-IP rate limiting at the gateway |
| RR-2 Shutdown-time claim overstated | FIX (wording only) | `src/config.ts` comments, the `docker-compose.yml` comment, PLAN.md sections 9 and 11, and DECISIONS #58 now say the rule covers the lock wait, the finalize's pool wait and the provider, not the pool wait before reserving or the Redis calls; under a saturated pool a request can exceed 9 s and its reservation then expires through the lease. No behaviour change |
| RR-3 Duplicate-header defense overstated | FIX (wording only) | DECISIONS #62 and the S-4 row now say the check catches a repeated header line, while a single `X-User-Id: a, b` value is accepted as an opaque user id (identity is trust-on-header by the brief) |
