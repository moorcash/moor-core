import { defineConfig, devices } from '@playwright/test';

// Loopback addresses rather than "localhost", so IPv4/IPv6 resolution cannot split the browser from the servers.
const WEB_ORIGIN = 'http://127.0.0.1:4173';
const API_ORIGIN = 'http://127.0.0.1:8787';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: WEB_ORIGIN,
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      // The real API, built and started as in production, on mock data (MOCK_NOT_PRIVATE, preview target).
      command: 'pnpm --filter @moor/api run build && pnpm --filter @moor/api run start',
      url: `${API_ORIGIN}/health`,
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '8787',
        CORS_ORIGINS: WEB_ORIGIN,
        LOG_LEVEL: 'warn',
        MOOR_BUILD_TARGET: 'preview',
        // The smoke test needs no database, even when a local .env selects Postgres.
        STORAGE_DRIVER: 'memory',
      },
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: 'pnpm run build && pnpm run preview --host 127.0.0.1',
      url: WEB_ORIGIN,
      env: {
        VITE_API_BASE_URL: API_ORIGIN,
      },
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
