// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig, devices } from '@playwright/test';

const WEB_PORT = 5173;

const serverEnv: Record<string, string> = {
  PIR_ENABLED: '0',
  SKIP_RATE_LIMIT: '1',
  ...(process.env.NYX_E2E_DATABASE_URL
    ? { DATABASE_URL: process.env.NYX_E2E_DATABASE_URL }
    : {}),
};

export default defineConfig({
  testDir: './e2e',
  testMatch: /(auth|settings|transportFallback)\.spec\.ts/,
  workers: 1,
  retries: 1,
  globalSetup: './e2e/global.setup.ts',
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: [
    {
      command: 'pnpm --filter nyx-server dev',
      url: 'http://localhost:4000/health',
      reuseExistingServer: !process.env.CI,
      timeout: 120 * 1000,
      env: serverEnv,
    },
    {
      command:
        `pnpm --filter nyx-web exec vite build && ` +
        `pnpm --filter nyx-web exec vite preview --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 300 * 1000,
      env: {
        NODE_ENV: 'production',
        VITE_APP_SECRET: 'nyx-e2e-app-secret-not-for-prod',
        VITE_API_URL: '/api',
        VITE_PIR_ENABLED: '0',
        VITE_OHTTP_ENABLED: '0',
        VITE_TRANSPORT_URL: 'https://127.0.0.1:33333',
      },
    },
  ],
});
