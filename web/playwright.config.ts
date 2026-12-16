// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig, devices } from '@playwright/test';

const e2eServerEnv: Record<string, string> = {
  PIR_ENABLED: '0',
  SKIP_RATE_LIMIT: '1',
  ...(process.env.NYX_E2E_DATABASE_URL
    ? { DATABASE_URL: process.env.NYX_E2E_DATABASE_URL }
    : {}),
};

const opfsAppE2E = process.env.NYX_E2E_OPFS_APP === '1';
const ignoredSpecs = [/a11y\.spec\.ts/, /pir\.spec\.ts/, /storage\.spec\.ts/, /pwa\.spec\.ts/];
if (!opfsAppE2E) ignoredSpecs.push(/opfsApp\.spec\.ts/);

export default defineConfig({
  testDir: './e2e',
  testIgnore: ignoredSpecs,
  fullyParallel: true,
  workers: 1,
  globalSetup: './e2e/global.setup.ts',
  reporter: [
    ['list'],
    ['html', { open: 'never' }],
    ['json', { outputFile: 'playwright-report/results.json' }],
  ],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'chrome',
      use: { ...devices['Desktop Chrome'], channel: 'chrome' },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },
  ],
  webServer: [
    {
      command: 'pnpm --filter nyx-server dev',
      url: 'http://localhost:4000/health',
      reuseExistingServer: !process.env.CI,
      timeout: 120 * 1000,
      env: e2eServerEnv,
    },
    {
      command: 'pnpm --filter nyx-web dev',
      url: 'http://localhost:5173',
      reuseExistingServer: !process.env.CI,
      timeout: 120 * 1000,
      env: {
        VITE_API_URL: '/api',
        VITE_PIR_ENABLED: '0',
        VITE_OHTTP_ENABLED: '0',
      },
    }
  ],
});
