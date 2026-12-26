// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  test as base,
  expect,
  webkit,
  type Browser,
  type BrowserContext,
  type TestInfo
} from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const persistent = process.env.NYX_PERSISTENT_CONTEXT === '1'

async function launchPersistent(userDataDir: string, testInfo: TestInfo): Promise<BrowserContext> {
  try {
    return await webkit.launchPersistentContext(userDataDir, {
      headless: true,
      baseURL: testInfo.project.use.baseURL,
      ignoreHTTPSErrors: testInfo.project.use.ignoreHTTPSErrors,
      viewport: testInfo.project.use.viewport
    })
  } catch (error) {
    rmSync(userDataDir, { recursive: true, force: true })
    throw error
  }
}

const persistentTest = base.extend<{ context: BrowserContext }>({
  context: async ({ browserName: _browserName }, use, testInfo) => {
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'nyx-webkit-profile-'))
    const context = await launchPersistent(userDataDir, testInfo)
    try {
      await use(context)
    } finally {
      await context.close().catch(() => {})
      rmSync(userDataDir, { recursive: true, force: true })
    }
  }
})

export async function newUserContext(
  browser: Browser,
  testInfo: TestInfo
): Promise<BrowserContext> {
  if (!persistent) return browser.newContext()
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'nyx-webkit-profile-'))
  const context = await launchPersistent(userDataDir, testInfo)
  context.once('close', () => rmSync(userDataDir, { recursive: true, force: true }))
  return context
}

export const test = persistent ? (persistentTest as unknown as typeof base) : base
export { expect }
