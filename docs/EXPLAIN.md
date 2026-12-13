# History query: EXPLAIN ANALYZE on the seed

Measured 2026-12-13 on PostgreSQL 17.12 (the compose `postgres` service), database `app`, after `npm run seed` (100,000 `succeeded` rows for `seed-user`, every 3 rows sharing a `created_at`, then `ANALYZE`). Page size 20, so the query asks for `LIMIT 21` (one extra row tells whether another page exists).

Index (migrations/001_generations.sql):

```sql
CREATE INDEX generations_history_idx
  ON generations (user_id, created_at DESC, id DESC)
  WHERE status = 'succeeded';
```

## The SQL the repository sends (src/repo/generation-repository.ts)

First page:

```sql
SELECT id, prompt, result, cached, created_at FROM generations
 WHERE user_id = $1 AND status = 'succeeded'
 ORDER BY created_at DESC, id DESC
 LIMIT $2;
```

Next pages (`$2` is the cursor's ISO timestamp with milliseconds, `$3` its id):

```sql
SELECT id, prompt, result, cached, created_at FROM generations
 WHERE user_id = $1 AND status = 'succeeded'
   AND (created_at, id) < ($2::timestamptz, $3::uuid)
 ORDER BY created_at DESC, id DESC
 LIMIT $4;
```

They were run as prepared statements with the parameter types left for Postgres to infer, as node-postgres sends them (inferred: `text, bigint` and `text, timestamptz, uuid, bigint`), and executed 7 times each. The deep page's cursor is the row at position 90,001 (`2026-11-21T03:59:59.999Z`, `42a30c64-a03f-4595-8baa-423caa4fc8c8`).

## First page (7th execution)

```
 Limit  (cost=0.42..3.77 rows=21 width=67) (actual time=0.010..0.015 rows=21 loops=1)
   Buffers: shared hit=4
   ->  Index Scan using generations_history_idx on generations  (cost=0.42..15970.67 rows=100000 width=67) (actual time=0.010..0.013 rows=21 loops=1)
         Index Cond: (user_id = 'seed-user'::text)
         Buffers: shared hit=4
 Planning Time: 0.030 ms
 Execution Time: 0.021 ms
```

## Deep page, 90,000 rows in (7th execution)

```
 Limit  (cost=0.42..15.60 rows=21 width=67) (actual time=0.021..0.026 rows=21 loops=1)
   Buffers: shared hit=5
   ->  Index Scan using generations_history_idx on generations  (cost=0.42..7376.16 rows=10203 width=67) (actual time=0.021..0.025 rows=21 loops=1)
         Index Cond: ((user_id = 'seed-user'::text) AND (ROW(created_at, id) < ROW('2026-11-21 03:59:59.999+00'::timestamp with time zone, '42a30c64-a03f-4595-8baa-423caa4fc8c8'::uuid)))
         Buffers: shared hit=5
 Planning Time: 0.041 ms
 Execution Time: 0.033 ms
```

Both read 4–5 buffers and 21 rows: the scan starts at the cursor position inside the index and stops after the page, so a deep page costs the same as the first (brief section 6: only the requested page is read). There is no Sort node, because the index order is the `ORDER BY`. The row comparison is an `Index Cond` (the scan's start point), not a filter.

## Generic plan

In the default `plan_cache_mode = auto`, Postgres kept choosing custom plans after the 5th execution (`pg_prepared_statements`: 0 generic, 7 custom), because the custom plan is estimated cheaper. Forcing the generic plan (`SET plan_cache_mode = force_generic_plan`) gives the same shape, which shows that the literal `status = 'succeeded'` lets a plan with `$n` parameters still match the partial index (DR1-M3):

```
-- first page
 Limit  (cost=0.42..1597.44 rows=10000 width=67) (actual time=0.019..0.025 rows=21 loops=1)
   Buffers: shared hit=4
   ->  Index Scan using generations_history_idx on generations  (cost=0.42..15970.67 rows=100000 width=67) (actual time=0.019..0.022 rows=21 loops=1)
         Index Cond: (user_id = $1)
         Buffers: shared hit=4
 Planning Time: 0.009 ms
 Execution Time: 0.041 ms

-- deep page
 Limit  (cost=0.42..965.47 rows=3333 width=67) (actual time=0.013..0.020 rows=21 loops=1)
   Buffers: shared hit=5
   ->  Index Scan using generations_history_idx on generations  (cost=0.42..9651.83 rows=33333 width=67) (actual time=0.013..0.019 rows=21 loops=1)
         Index Cond: ((user_id = $1) AND (ROW(created_at, id) < ROW($2, $3)))
         Buffers: shared hit=5
 Planning Time: 0.010 ms
 Execution Time: 0.030 ms
```
