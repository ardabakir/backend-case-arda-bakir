-- Seeds 100,000 succeeded generations for one user, for the history EXPLAIN
-- (brief section 5). Run it with:
--   docker compose exec -T postgres psql -U app -d app -v ON_ERROR_STOP=1 < db/seed.sql
-- It can be re-run: it first deletes the seed user's rows.

\set seed_user 'seed-user'

BEGIN;

DELETE FROM generations WHERE user_id = :'seed_user';

-- Rows go back in time from the end of yesterday (UTC), so the seed user still
-- has today's full quota (review M1-4). Every 3 consecutive rows share one
-- created_at, so keyset paging has ties to get right. 1 in 4 rows is a cache hit.
INSERT INTO generations
  (user_id, prompt, prompt_normalized, result, cached, status, quota_day, created_at)
SELECT
  :'seed_user',
  'Seed prompt ' || i,
  'seed prompt ' || i,
  'Sonuç: seed prompt ' || i,
  i % 4 = 0,
  'succeeded',
  (ts AT TIME ZONE 'UTC')::date,
  ts
FROM generate_series(1, 100000) AS i,
     LATERAL (
       SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
              - interval '1 millisecond'
              - ((i / 3) * interval '1 minute') AS ts
     ) AS t;

COMMIT;

-- Fresh planner statistics, so EXPLAIN shows the plan production would use.
ANALYZE generations;

SELECT count(*) AS seeded_rows,
       count(DISTINCT created_at) AS distinct_created_at,
       count(*) FILTER (WHERE quota_day >= (now() AT TIME ZONE 'UTC')::date) AS rows_today
  FROM generations
 WHERE user_id = :'seed_user';
