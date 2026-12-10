import { defineConfig } from 'vitest/config';

// Circuit tests compile with circom and run Groth16 in WebAssembly, which takes far longer than unit tests.
export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
