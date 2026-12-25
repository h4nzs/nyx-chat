// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig, devices } from '@playwright/test'
import { playwrightServerEnv } from './playwright.serverEnv'

export default defineConfig({
  testDir: './e2e',
  testMatch: /a11y\.spec\.ts/,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure'
  },
  projects: [
    { name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } },
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } }
  ],
  webServer: [
    {
      command: 'pnpm --filter nyx-server dev',
      url: 'http://localhost:4000/health',
      reuseExistingServer: true,
      timeout: 120 * 1000,
      env: playwrightServerEnv()
    },
    {
      command: 'pnpm --filter nyx-web dev',
      url: 'http://localhost:5173',
      reuseExistingServer: true,
      timeout: 120 * 1000,
      env: { VITE_API_URL: '/api', VITE_PIR_ENABLED: '0', VITE_OHTTP_ENABLED: '0' }
    }
  ]
})
