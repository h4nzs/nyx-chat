// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig, devices } from '@playwright/test';

const WEB_PORT = 5276;

export default defineConfig({
  testDir: './e2e',
  testMatch: /pwa\.spec\.ts/,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: `pnpm --filter nyx-web exec vite build && pnpm --filter nyx-web exec vite preview --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 300 * 1000,
      env: {
        NODE_ENV: 'production',
        VITE_APP_SECRET: 'nyx-e2e-app-secret-not-for-prod',
        VITE_API_URL: '/api',
        VITE_PIR_ENABLED: '0',
        VITE_OHTTP_ENABLED: '0',
      },
    },
  ],
});
