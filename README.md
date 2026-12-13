# AppNation Backend Case

Word count excludes EXPLAIN blocks and the "10 instances" answer.

## Setup and tests

Node 24, PostgreSQL 17, Redis 7; tests need the stack up.

```bash
docker compose up -d --build --wait
npm ci
npm test
npm run seed
```

## Time and known gaps

About 8 hours.

- A repeated prompt from any user sent before the first answer costs quota.
- Paging can miss a row committed slightly late; `createdAt` ties are safe.
- Malformed requests get Fastify's error body, not ours.
- 32 KB body limit precedes trimming.
- A prompt with ~8,000 stacked accents costs ~30 ms CPU (cheap DoS); fix: reject 30+ accents in a row.
- Security trade-offs: [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

## Quota under concurrency

Each reservation is one transaction under a per-user Postgres advisory lock: count today's non-cached rows; if under 5, insert a `pending` row. Provider failures delete it.

## Index and EXPLAIN

Partial index in query order: reads only the page, no sort. Deep page, 90,000 rows in:

```sql
CREATE INDEX generations_history_idx
  ON generations (user_id, created_at DESC, id DESC)
  WHERE status = 'succeeded';

SELECT id, prompt, result, cached, created_at FROM generations
 WHERE user_id = $1 AND status = 'succeeded'
   AND (created_at, id) < ($2::timestamptz, $3::uuid)
 ORDER BY created_at DESC, id DESC
 LIMIT $4;
```

```
 Limit  (cost=0.42..15.60 rows=21 width=67) (actual time=0.021..0.026 rows=21 loops=1)
   Buffers: shared hit=5
   ->  Index Scan using generations_history_idx on generations  (cost=0.42..7376.16 rows=10203 width=67) (actual time=0.021..0.025 rows=21 loops=1)
         Index Cond: ((user_id = 'seed-user'::text) AND (ROW(created_at, id) < ROW('2026-11-21 03:59:59.999+00'::timestamp with time zone, '42a30c64-a03f-4595-8baa-423caa4fc8c8'::uuid)))
         Buffers: shared hit=5
 Planning Time: 0.041 ms
 Execution Time: 0.033 ms
```

## Technical choice

The reservation is the generation row, not a counter: a crash can't lose a slot (leases expire); quota used = row count.

## AI use

I used Claude Code to draft the design, implement the code and write the tests under my direction. I verified its work through independent code reviews after each milestone, my own manual inspection of the code, the concurrency and cache tests against real Postgres and Redis, and by running the brief's verification flow.

## If the service scales to 10 instances and Redis becomes unavailable for one minute

- **Quota:** unaffected. It never touches Redis: the per-user advisory lock and the row count are in Postgres, shared by all 10 instances, so the limit holds exactly as before.
- **Cache:** fails open on every instance, so no request fails because of Redis.
  - A failed cache read counts as a cache miss. A failed cache write is skipped and logged.
  - Redis down (connections refused): every cache read and write fails immediately.
  - Redis hanging (connection open, no answers): each cache read or write gives up after 200 ms, so a request waits at most 400 ms extra. After 1 s without answers, the client drops the connection, and cache reads and writes fail immediately again.
  - Nothing keeps piling up in memory meanwhile. An instance that starts during the outage still starts. The client reconnects on its own and caching resumes.
- **Effect for that minute:** correctness doesn't change, but users pay more.
  - A repeated prompt calls the provider again and uses quota, because nothing can be read from the cache.
  - A user who is out of quota gets 429 where a cached result would have been returned.
  - Provider load and response times go up.
- **What I'd change:**
  - Run Redis with a replica and automatic failover (e.g. a managed Multi-AZ setup), and alert on the cache error rate.
  - While Redis is failing, look up the user's own identical prompt from the last 10 minutes in Postgres, using the existing history index. A user paying quota again for their own repeated prompt is the part of the outage they would notice, and this is the easy fix: no new index, a cheap query.
  - I wouldn't look up other users' prompts the same way. Users never see each other's requests, so that extra quota use goes unnoticed, and the lookup would need a new index and move the cache load onto Postgres, the quota's source of truth.
