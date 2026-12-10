import { defineConfig } from 'vitest/config';

// Proving a join-split takes several seconds per transaction and the test proves nine.
export default defineConfig({
  test: {
    include: ['test/e2e/**/*.e2e.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
