// Connection settings for tests (PLAN.md section 9; DECISIONS #33). Tests run on
// the host against the compose Postgres and Redis through their published ports.
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://app:app@localhost:5432/app_test';

// Redis DB 1, so tests never touch the app's cache in DB 0.
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';
