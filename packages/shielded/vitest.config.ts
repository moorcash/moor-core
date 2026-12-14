import { defineConfig } from 'vitest/config';

// The end-to-end test needs anvil, forge and the UNSAFE proving key; it runs with `test:e2e` (vitest.e2e.config.ts).
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/e2e/**'],
    // Several tests build real Groth16 proofs; on a shared CI runner one can take well over vitest's 5 s default.
    testTimeout: 60_000,
  },
});
