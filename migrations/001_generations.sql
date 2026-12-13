-- Up Migration

-- One table holds both history and quota usage (PLAN.md section 3).
-- A quota reservation is a row inserted as 'pending' (section 4).
CREATE TABLE generations (
  id                uuid           PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           text           NOT NULL CHECK (user_id <> ''),  -- max length is checked in the app (configurable)
  prompt            text           NOT NULL,                        -- trimmed original, returned to the client
  prompt_normalized text           NOT NULL,
  result            text,                                           -- NULL while pending
  cached            boolean        NOT NULL,
  status            text           NOT NULL CHECK (status IN ('pending', 'succeeded')),
  -- The UTC day the slot was charged to, from the DB clock. Informational only for cached rows.
  quota_day         date           NOT NULL DEFAULT ((now() AT TIME ZONE 'UTC')::date),
  lease_expires_at  timestamptz,                                    -- set only while pending
  -- Millisecond precision matches a JS Date exactly, so cursors round-trip.
  created_at        timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT generations_result_when_succeeded CHECK (status = 'pending' OR result IS NOT NULL),
  -- A pending row with no lease would never be cleaned up, and its quota slot would be lost.
  CONSTRAINT generations_lease_when_pending CHECK (status = 'succeeded' OR lease_expires_at IS NOT NULL),
  -- A cache hit is saved as succeeded at once; only provider calls reserve.
  CONSTRAINT generations_cached_is_succeeded CHECK (NOT cached OR status = 'succeeded')
);

-- History: equality on user_id, then an ordered scan with no sort step.
-- Queries must use the predicate as a literal (status = 'succeeded'), not $n.
CREATE INDEX generations_history_idx
  ON generations (user_id, created_at DESC, id DESC)
  WHERE status = 'succeeded';

-- Quota count: only non-cached rows of one user on one day (at most DAILY_QUOTA rows).
CREATE INDEX generations_quota_idx
  ON generations (user_id, quota_day)
  WHERE cached = false;

-- Cleanup of dead reservations: only the few pending rows.
CREATE INDEX generations_pending_idx
  ON generations (user_id)
  WHERE status = 'pending';

-- Down Migration

DROP TABLE generations;
