import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        // Pure and service unit tests: no Docker needed.
        test: { name: 'unit', include: ['test/unit/**/*.test.ts'] },
      },
      {
        // Real Postgres and Redis from docker compose (PLAN.md section 7).
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          // Once before the integration tests: migrate app_test, truncate it,
          // flush Redis DB 1. No per-test wipes (R2-H1).
          globalSetup: ['test/global-setup.ts'],
        },
      },
    ],
  },
});
