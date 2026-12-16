// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import { defineConfig } from '@playwright/test'

import baseConfig from './playwright.config'

const core = JSON.parse(
  readFileSync(new URL('./e2e/core-specs.json', import.meta.url), 'utf8')
) as {
  specs: string[]
}

export default defineConfig({
  ...baseConfig,
  testMatch: core.specs.map((spec) => `e2e/${spec}`),
  testIgnore: [],
  reporter: [
    ['list'],
    ['blob', { outputDir: process.env.NYX_E2E_BLOB_DIR ?? 'blob-report' }],
    [
      'json',
      { outputFile: process.env.NYX_E2E_JSON_REPORT ?? 'playwright-report/core-results.json' }
    ]
  ]
})
