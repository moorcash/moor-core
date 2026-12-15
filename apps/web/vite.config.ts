import { createReadStream, statSync } from 'node:fs';

import react from '@vitejs/plugin-react';
import { loadEnv, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/**
 * Dev only: serves the join-split circuit and its UNSAFE proving key straight from the circuits build folder, so the
 * 57 MB key never lands in the app or its build. Paths come from .env.development.local, which `pnpm dev:chain`
 * writes while the local chain runs.
 */
function provingFiles(env: Record<string, string>): Plugin {
  const files: Record<string, string | undefined> = {
    '/__moor/proving/joinsplit.wasm': env.MOOR_JOINSPLIT_WASM,
    '/__moor/proving/joinsplit.zkey': env.MOOR_JOINSPLIT_ZKEY,
  };
  return {
    name: 'moor-proving-files',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = files[req.url?.split('?')[0] ?? ''];
        if (!path) return next();
        let size: number;
        try {
          size = statSync(path).size;
        } catch {
          res.statusCode = 404;
          res.end('Proving file not built. Run `pnpm dev:chain`.');
          return;
        }
        res.setHeader(
          'content-type',
          path.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
        );
        res.setHeader('content-length', size);
        createReadStream(path).pipe(res);
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), provingFiles(loadEnv(mode, process.cwd(), 'MOOR_'))],
  // The app and @moor/shielded must share one viem, so a client made here is the one the engine reads with.
  resolve: { dedupe: ['viem'] },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
}));
