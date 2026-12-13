# Code review: M0 (scaffold)

Reviewed 2026-12-12 against `case-study.pdf`, PLAN.md (sections 2, 5, 8, 9, 10, 11, 12) and DECISIONS.md (#32–36).

**Summary.** M0 is in good shape. Typecheck is clean, the 47 unit tests pass, the image builds and runs as a non-root `node` PID 1, the compose stack comes up healthy, `app_test` exists, and graceful shutdown completes in about 2 ms when it's idle. The Redis client behaves as PLAN section 5 says: it fails fast, a failed first connect leaves it reconnecting in the background (checked against a port that opened later), and a server that hangs is caught by `commandTimeout`. There are no high-severity findings. One medium: when Postgres is down, requests get 500, not the 503 that decision #34 promises. Four lows: a SIGTERM sent during startup is lost, a few Fastify responses skip the error handler and don't have the `{ "error": code }` shape, there's a rare race in the Postgres healthcheck on first init, and one M0 "done when" check passes no matter what.

---

### M0-1 (medium): "Postgres down" maps to 500 `internal_error`, not 503 as decision #34 says
- **File:** `src/http/errors.ts:26-36`
- **What's wrong:** Only `55P03` and pg-pool's queue-wait message (`timeout exceeded when trying to connect`) become `service_busy`. The errors you actually get when the DB is down or restarting all fall through to `internal_error`. Decision #34 says "Postgres unreachable at startup is logged, not fatal (**requests get 503 until it's back**)", and `server.ts:31-32` repeats it. The code doesn't do this.
- **Failure scenario:** In M3, `docker compose stop postgres` (or an RDS failover) makes every POST/GET return 500 `internal_error` instead of 503 `service_busy`. The ALB/clients see it as a server bug, not as an outage they can retry.
- **Verified:** Ran real `pg.Pool` errors through `toErrorCode` (`scratchpad/m1.mts`):
  - port closed: `ECONNREFUSED` gives `internal_error`
  - host unreachable: `Connection terminated due to connection timeout` (pg-pool `index.js:276`, a different message from line 224) gives `internal_error`
  - in-flight query during a DB restart: `57P01` (admin_shutdown) gives `internal_error`. An idle-client kill also produced `57P01`.
- **Fix:** Map connection-level failures to `service_busy`: Node socket codes (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`), SQLSTATE classes `08xxx` (connection exception) and `57P0x` (admin/crash shutdown, cannot connect now), and both pg-pool timeout messages (`/timeout exceeded when trying to connect|Connection terminated/`). Add these cases to `test/unit/app.test.ts`. The other option is to amend #34, but then the plan and the code agree on a 500 during an outage, which is worse.

### M0-2 (low): a SIGTERM that arrives during startup is lost; Docker then SIGKILLs the instance after it has started serving
- **File:** `src/server.ts:33-38, 69-70`
- **What's wrong:** The signal handlers are registered only after `pool.query('SELECT 1')` and `connectRedis()` have finished. With unreachable dependencies that takes up to about 4 s (2 s pg connection timeout + 2 s Redis `connectTimeout`). Node installs no SIGTERM handler by default, and the kernel ignores signals without a handler for PID 1. So the signal is dropped, startup carries on, the server starts listening, and Docker kills it with SIGKILL when the grace period runs out.
- **Failure scenario:** A deploy or scale-in stops an instance that is still starting while a dependency is slow. The instance comes up, takes traffic for a few seconds, then gets SIGKILLed in the middle of requests (exit 137). A killed request's pending reservation is recovered only through the lease.
- **Verified:** I ran the built image in a throwaway container with an unreachable `DATABASE_URL`/`REDIS_URL` and ran `docker stop -t 10` 1 s after start. It took 11 s, exit code 137, and the logs show `Server listening` *after* the signal. The same command run after startup finished took 0 s, exit 0, and logged `shutdown complete`.
- **Fix:** Register the handlers first thing in `main()`. If a signal has already arrived when startup finishes, skip `listen` and close the pool and Redis. (Adding `init: true` in compose only gets SIGTERM's default action back, which exits without draining. That's acceptable during startup, but it doesn't make the shutdown graceful.)

### M0-3 (low): some Fastify responses skip `errorHandler` and break the `{ "error": "<code>" }` contract
- **File:** `src/app.ts:18-32` (missing `frameworkErrors` and `clientErrorHandler` options)
- **What's wrong:** PLAN section 2 says *every* error response has the shape `{ "error": "<code>" }`. Fastify answers three cases itself, before `setErrorHandler` runs:
  - a malformed URL: `GET /%c0%zz` returns 400 `{"error":"Bad Request","code":"FST_ERR_BAD_URL","message":"'/%c0%zz' is not a valid url component","statusCode":400}`. This echoes the input back and exposes a framework code.
  - headers over 16 KB: 431 `{"error":"Request Header Fields Too Large",…,"statusCode":431}`. A very long `X-User-Id` falls in this case.
  - an HTTP request that can't be parsed: 400 `{"error":"Bad Request","message":"Client Error","statusCode":400}`.
- **Verified:** curl against the running API on :3000, and `inject` (`scratchpad/f1.mts`).
- **Fix:** Pass `frameworkErrors: (err, req, reply) => errorHandler(err, req, reply)` to `Fastify()`, and map `FST_ERR_BAD_URL` (and `FST_ERR_MAX_PARAM_LENGTH`) to `not_found`. The parser-level 400 and 431 happen before a request object exists. Either add a `clientErrorHandler` that writes `{"error":"invalid_body"}` (or leaves 431 alone), or list them in the README's known gaps.

### M0-4 (low): the Postgres healthcheck can report healthy while init is still running, so `migrate` can hit ECONNREFUSED
- **File:** `docker-compose.yml:22`
- **What's wrong:** `pg_isready -U app -d app` with no `-h` connects through the Unix socket. During first-volume init, the image's entrypoint runs a temporary server with `listen_addresses=''` (`/usr/local/bin/docker-entrypoint.sh:297`): socket only, no TCP. That server answers `pg_isready`, then shuts down and the real server starts. If a healthcheck runs inside that window, compose starts `migrate`. Its TCP connection to `postgres:5432` can then be refused, and node-pg-migrate doesn't retry, so `migrate` exits 1 and the `api` (`service_completed_successfully`) never starts.
- **Verified:** The entrypoint line above. This run's logs show the temporary server accepting connections from 15:20:34.697 to 15:20:34.899, between "ready to accept connections" and "database system is shut down". `pg_isready -h 127.0.0.1` works against the running server. It's rare: the window is about 0.2 s and the interval is 2 s.
- **Fix:** `test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U app -d app"]`. The temporary server has no TCP listener, so the check passes only once the real server is up.

### M0-5 (low): the "done when" check "`docker compose restart postgres` doesn't kill the API" passes whether or not the listener is there
- **File:** `src/repo/pool.ts:13-17`, PLAN.md section 12 (M0 "done when")
- **What's wrong:** In M0 the only query is the startup `SELECT 1`. pg-pool's default `idleTimeoutMillis` is 10 s, so the pool is empty 10 s after boot. A Postgres restart after that has no idle client to error on, and the API would survive even without `pool.on('error')`. The check doesn't test R2-M3.
- **Verified:** `scratchpad/p2.mts`: `idleCount` is 1 after the query and 0/0 after 11 s. With an idle client present, `pg_terminate_backend` made the pool emit `57P01`, the listener logged it, and the next query succeeded. So the listener itself is correct and works. Only the acceptance check proves nothing.
- **Fix:** No code change is needed. Re-run the restart check once M3 has traffic (or within 10 s of a request), or add a small integration test that terminates an idle backend, as above, and asserts the process is still alive.

---

### Checked and fine
- **Config:** digits-only parsing rejects `1e3`/`0x10`/`-1`/`5.0`/overflow; empty means default; every problem is collected; PORT ≤ 65535; default ≤ max limit; the lease rule matches PLAN section 4 exactly (`lease×1000 ≥ timeout+5000`); defaults match section 9. Decision #33 is respected: `TEST_*` isn't read in `src/`.
- **Error codes:** all 15 codes from PLAN section 2 are in `ERROR_STATUS` with the plan's statuses. 5xx responses never include the message (only `{error}`, with details in the log only). Fastify's parse/validation errors map as planned (413, 415, 400 for broken/empty JSON, a bad Content-Length, `__proto__`, `constructor.prototype`, a number prompt, `null`/`[]` bodies, `text/plain`); `charset=latin1` JSON is accepted. I found no Fastify error with a 4xx status other than 400 that reaches the handler and gets mis-mapped to 500. Note for M4: a *querystring* schema failure also maps to `invalid_body` (checked). That's correct only while routes validate `limit`/`cursor` by hand, as the comment says; `err.validationContext` can tell them apart if needed.
- **The tests themselves:** the `__proto__` and constructor cases fail because of the poisoning check, not the schema (the body has a valid `prompt`). The 413 and 415 cases exercise the real Fastify paths.
- **Shutdown:** ordering is close app, then pool, then Redis (`quit` if ready, else `disconnect`). The 9 s timer is below the 10 s `stop_grace_period`, and it's unref'd. `once` plus a flag handles repeated signals. In-flight requests finish while idle keep-alive sockets are closed (checked with a 1 s request during `close()`). pino writes synchronously, so `shutdown complete` is flushed before `process.exit`.
- **ioredis options** match section 5; with Redis down, commands fail at once ("enableOfflineQueue options is false"); error listener present.
- **Dockerfile:** multi-stage, `npm ci --omit=dev` (runtime deps: fastify, ioredis, node-pg-migrate, pg, pino), `migrations/` copied, `USER node` (uid 1000 checked), PID 1 is `node dist/server.js`, layer caching is right. `.dockerignore` excludes node_modules/dist/test/docs. node-pg-migrate ignores `migrations/.gitkeep` ("No migrations to run!").
- **Compose:** `migrate` waits for postgres to be healthy and `api` waits for migrate to complete successfully, as planned. Redis `service_started` is intentional (#34). The init script created `app_test`. The `wget` healthcheck works on alpine (container is healthy).
- **TS/ESM:** `nodenext` with `.js` imports; `tsconfig.build.json` builds cleanly to `dist/` (checked to the scratchpad); typecheck is clean; Vitest picks up `test/**/*.test.ts`.
- There's only one copy of pino (10.4.0), so Fastify's `loggerInstance` and the shared logger are the same library (#35).

---

## Resolution (2026-12-12)

| Finding | Outcome |
|---|---|
| M0-1 | **Fixed.** `src/http/errors.ts` `isDbUnavailable()`: socket errors (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`), SQLSTATE `08xxx` and `57P01–57P03`, and both pg-pool timeout messages → 503 `service_busy`. 10 new unit cases, including two that must stay 500. |
| M0-2 | **Fixed.** `src/server.ts` registers the signal handlers before the startup connections and skips `listen` if a signal arrived meanwhile. Reproduced the reviewer's scenario (unreachable DB and Redis, `docker stop` 1 s after start): before, 11 s and exit 137; after, 1 s, exit 0, `shutdown complete`. |
| M0-3 | **Partly fixed.** `frameworkErrors: errorHandler`; a malformed URL now gets 404 `{"error":"not_found"}` (unit test plus curl). Errors from Node's HTTP parser (headers over 16 KB → 431, an unparseable request) happen before any request exists and keep Node's default response: a README known gap (DECISIONS #37). |
| M0-4 | **Fixed.** The healthcheck is `pg_isready -h 127.0.0.1 …` (TCP), so the temporary socket-only server never counts as healthy. |
| M0-5 | **No change.** The M0 check did exercise the listener: Postgres was restarted 2 s after an API restart, while the startup client was still idle, and the log shows the listener catching `57P01`. The check is repeated under traffic in M3 (added to PLAN.md M3). |
