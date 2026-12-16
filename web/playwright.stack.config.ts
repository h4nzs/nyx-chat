// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.NYX_STACK_BASE_URL || 'http://localhost:8080'

export default defineConfig({
  testDir: './e2e',
  testIgnore: [
    /a11y\.spec\.ts/,
    /pir\.spec\.ts/,
    /storage\.spec\.ts/,
    /opfsApp\.spec\.ts/,
    /pwa\.spec\.ts/
  ],
  fullyParallel: true,
  workers: 1,
  globalSetup: './e2e/global.setup.ts',
  reporter: [
    ['list'],
    ['html', { open: 'never' }],
    ['json', { outputFile: 'playwright-report/results.json' }]
  ],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] }
    },
    {
      name: 'chrome',
      use: { ...devices['Desktop Chrome'], channel: 'chrome' }
    }
  ]
})
