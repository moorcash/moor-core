import { defineConfig, devices } from '@playwright/test';

// A loopback address rather than "localhost", so IPv4/IPv6 resolution cannot split the browser from the server.
const WEB_ORIGIN = 'http://127.0.0.1:4173';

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
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 812 } } },
  ],
  webServer: {
    // The production build, as it ships: no contract addresses set, so every feature that needs one says so.
    command: 'pnpm run build && pnpm run preview --host 127.0.0.1',
    url: WEB_ORIGIN,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
