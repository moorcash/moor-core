import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // One real Postgres server per run: TEST_DATABASE_URL if set (CI), otherwise an embedded one.
    globalSetup: ['test/postgres/global-setup.ts'],
    // Creating a database per test file serialises on the server, so tests that make their own can wait a while
    // when every worker starts at once.
    hookTimeout: 60_000,
    testTimeout: 30_000,
  },
});
