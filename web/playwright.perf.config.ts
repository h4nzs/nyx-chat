// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.NYX_STACK_BASE_URL || 'http://localhost:8080'

// Real-user-flow perf run on the full stack with the production bundle.
// Report-only until a stable baseline exists.
export default defineConfig({
  testDir: './e2e',
  testMatch: /perf\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  globalSetup: './e2e/global.setup.ts',
  timeout: 300_000,
  expect: { timeout: 30_000 },
  reporter: [['list'], ['json', { outputFile: 'perf-report/playwright.json' }]],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  projects: [
    {
      name: 'chrome',
      use: { ...devices['Desktop Chrome'], channel: 'chrome' }
    }
  ]
})
