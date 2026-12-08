import { builtinModules } from 'node:module';

import { defineConfig } from 'vite';

import pkg from './package.json' with { type: 'json' };

// Bundles the server and the workspace packages it imports (they ship TypeScript source) into one ESM file.
// Third-party dependencies stay external and are resolved from node_modules at runtime.
const external = [
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
  ...Object.keys(pkg.dependencies).filter((name) => !name.startsWith('@moor/')),
];

export default defineConfig({
  build: {
    ssr: 'src/server.ts',
    outDir: 'dist',
    target: 'node24',
    sourcemap: true,
    emptyOutDir: true,
    rollupOptions: {
      external: (id) => external.some((name) => id === name || id.startsWith(`${name}/`)),
    },
  },
  ssr: {
    noExternal: [/^@moor\//],
  },
});
