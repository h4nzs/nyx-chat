// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test as base, expect, webkit, type BrowserContext } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const persistent = process.env.NYX_PERSISTENT_CONTEXT === '1'

const persistentTest = base.extend<{ context: BrowserContext }>({
  context: async ({ browserName: _browserName }, use, testInfo) => {
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'nyx-webkit-profile-'))
    const context = await webkit.launchPersistentContext(userDataDir, {
      headless: true,
      baseURL: testInfo.project.use.baseURL,
      ignoreHTTPSErrors: testInfo.project.use.ignoreHTTPSErrors,
      viewport: testInfo.project.use.viewport
    })
    try {
      await use(context)
    } finally {
      await context.close().catch(() => {})
      rmSync(userDataDir, { recursive: true, force: true })
    }
  }
})

export const test = persistent ? (persistentTest as unknown as typeof base) : base
export { expect }
