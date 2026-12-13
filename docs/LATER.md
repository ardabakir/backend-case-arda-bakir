# Later: optional work, the first to drop

None of this is required by the brief. This file lists optional work and what happened to each item. Item 1 was built during M3 and M4, item 2 is half done, and the rest were not built. Items 5 and 11 address a behaviour gap (a repeated prompt sent before the first answer arrives also calls the provider and costs quota, including a user's own retry), which is also in the README's known gaps.

| # | Item | Why it's worth it | Cost / status |
|---|---|---|---|
| 1 | Extra tests: 502/504 don't use quota, cache hit when quota is exhausted, Redis down → fail-open, `limit`/`cursor` validation | backs up the claims we make in the README | **Done** (M3/M4: `test/integration/generations.test.ts`, `test/unit/service/generation-service.test.ts`, `test/unit/domain/cursor.test.ts`, `limit.test.ts`) |
| 2 | `scripts/verify.sh`: the brief's verification flow as a script | reviewers can reproduce it with one command | S. **Half done:** the steps are in `docs/VERIFICATION.md`, not yet one script |
| 3 | Compose profile with a small load balancer (nginx) and `--scale api=3` for checking multiple instances by hand | the automated multi-instance test already covers correctness | S |
| 4 | Remaining quota: `X-Quota-Remaining` header or `GET /v1/quota` | makes "remaining quota unchanged" visible through the API (not required) | S |
| 5 | When the same prompt arrives again while the first request is still waiting for the provider, make the second one wait and reuse the first one's answer instead of calling the provider again (a Redis `SET NX` lock per prompt) | fewer provider calls under load; also stops a user's own retry from costing a second slot | M |
| 6 | Linting and formatting setup (ESLint + Prettier) | code tidiness | S |
| 7 | OpenAPI document generated from the Fastify schemas | documentation | S |
| 8 | Live config reload: change limits (quota, timeouts, page size) while the service runs, with no redeploy or downtime | stop a bug or incident quickly | M |
| 9 | Load and soak tests with k6 (in `loadtest/`, run against `docker compose` with several API instances) | proves the scaling and resource-usage claims with numbers | M |
| 10 | Cache fallback during a Redis outage: only when Redis errors, look up the user's own identical prompt from the last 10 minutes in Postgres (existing history index) | a user's own repeat doesn't cost quota while Redis is down (DECISIONS #68; a shared lookup is deliberately left out) | S |
| 11 | Idempotency key for retries: the client sends an `Idempotency-Key` header; the server stores the first response under (user, key) for a few minutes and returns it for a repeat, so a double-tap or network retry of an in-flight or finished request costs one slot, not two | the case users feel most: one user's own retry spending quota (DECISIONS #69). Simpler than item 5 and needs a client change | S–M |

**Note on item 8:** a running process can't see changes to its own environment variables. Live reload therefore needs a config source the service checks every N seconds. **Because we run many instances (PLAN.md section 11), the source must be shared**: a `settings` table or a Redis key, not a per-instance file. Every instance picks up a change within one polling interval. Each new value is validated with the same rules as at startup, and a bad value is ignored and logged instead of being applied. Startup environment variables stay as the defaults. PLAN.md section 9's single `config.ts` is the right place to add this, because every part of the app already reads its config from there.


**Note on item 9:** k6 is a load-testing tool that takes test scripts in JavaScript; it runs as its own docker container, so nothing extra gets installed. The tests:
- **Load:** many users with a realistic mix (mostly new prompts, some repeats so the cache gets hits, some users past their quota). Record p95/p99 latency and error rates. After the run, check with SQL that **no user has more than `DAILY_QUOTA` non-cached rows on any day**, which is the quota rule checked under real load.
- **Soak:** steady, moderate traffic for 1–2 hours. Watch each instance's memory (RSS) for steady growth (brief requirement 6: nothing grows without limit), plus event-loop lag, Postgres connections and Redis memory.
- **Failure during load:** stop Redis for one minute in the middle of a run. Expect no errors, only lower throughput and no cache hits, and confirm the quota still holds. This backs up our README answer to the "Redis down for one minute" question with evidence.
