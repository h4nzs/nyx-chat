// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
//
// Real-user-flow benchmark on the production bundle (`scripts/sim/perf.sh`).
// Report-only: writes JSON with p50/p95 and enforces no latency threshold.
import { expect, test } from '@playwright/test'
import type { BrowserContext, Locator, Page } from '@playwright/test'
import {
  acceptMessageRequestIfShown,
  dismissModalCloseButton,
  dismissOnboardingTour,
  expectPeerReceivesMessage,
  registerUser,
  sendChatMessage
} from './helpers/registration'
import {
  PerfReport,
  formatPerfSummary,
  latestMeasure,
  newMarkTimes,
  readPerfSnapshot,
  type PerfSnapshot
} from './helpers/perf'

const PASSWORD = 'StrongPass123!'
const DECRYPT_BATCH_MESSAGES = Math.max(
  1,
  Number(process.env.NYX_PERF_DECRYPT_BATCH_MESSAGES || '5')
)
const stamp = Date.now()
const aliceName = 'Perf Alice'
const aliceUsername = `perf_alice_${stamp}`
const bobName = 'Perf Bob'
const bobUsername = `perf_bob_${stamp}`

const report = new PerfReport()

let contextA: BrowserContext
let contextB: BrowserContext
let pageA: Page
let pageB: Page

const MESSAGE_INPUT = 'main form input[type="text"], main form textarea'

test.describe.configure({ mode: 'serial' })

async function registerPerfUser(page: Page, displayName: string, username: string): Promise<void> {
  await page.goto('/register')
  const initButton = page.getByRole('button', { name: /Initialize Identity/i })
  for (let attempt = 1; ; attempt++) {
    try {
      await expect(initButton).toBeEnabled({ timeout: 60_000 })
      break
    } catch (error) {
      if (attempt >= 3) throw error
      await page.reload({ waitUntil: 'domcontentloaded' })
    }
  }

  const fillStable = async (locator: Locator, value: string) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await locator.fill(value)
      try {
        await expect(locator).toHaveValue(value, { timeout: 3000 })
        return
      } catch {}
    }
    await expect(locator).toHaveValue(value, { timeout: 5000 })
  }

  await fillStable(page.getByRole('textbox', { name: /Display Name/i }), displayName)
  await fillStable(page.getByRole('textbox', { name: /Username/i }), username)
  await fillStable(page.getByRole('textbox', { name: /Password/i }), PASSWORD)
  await page.getByRole('button', { name: /Initialize Identity/i }).click()

  // Choose Proof of Trust (PoW) instead of skipping, so the benchmark measures
  // the real anti-abuse step separately from Argon2 and the network.
  const powButton = page.getByRole('button', { name: /Proof of Trust/i })
  await expect(powButton).toBeVisible({ timeout: 180_000 })
  await powButton.click()

  await page
    .getByRole('button', { name: /Acknowledge/i })
    .waitFor({ state: 'visible', timeout: 180_000 })
  await page.getByRole('button', { name: /Acknowledge/i }).click()
  await page
    .getByRole('button', { name: /Sequence Recorded/i })
    .waitFor({ state: 'visible', timeout: 30_000 })
  await page.getByRole('button', { name: /Sequence Recorded/i }).click()

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await dismissModalCloseButton(page, 15_000))) break
    await page.waitForTimeout(500)
  }

  const skipSystemInit = page.getByRole('button', { name: /Skip for now/i })
  try {
    await skipSystemInit.waitFor({ state: 'visible', timeout: 15_000 })
    await skipSystemInit.click()
    await skipSystemInit.waitFor({ state: 'hidden', timeout: 5000 })
  } catch {}

  await expect(page.locator('#global-search-input')).toBeVisible({ timeout: 60_000 })
  await dismissOnboardingTour(page)
}

async function searchAndOpenUser(page: Page, username: string): Promise<void> {
  const input = page.locator('#global-search-input')
  const result = page
    .getByRole('button')
    .filter({ hasText: `@${username}` })
    .first()
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    await input.fill('')
    await input.fill(username)
    try {
      await expect(result).toBeVisible({ timeout: 5000 })
      await result.click()
      await expect(page.locator(MESSAGE_INPUT).first()).toBeVisible({ timeout: 30_000 })
      return
    } catch {
      await page.waitForTimeout(2500)
    }
  }
  throw new Error(`user search did not return @${username} within 120s`)
}

async function recordLatest(
  flow: string,
  metric: string,
  snapshot: PerfSnapshot,
  meta?: Record<string, string | number | boolean>
): Promise<void> {
  const value = latestMeasure(snapshot, metric)
  if (value !== undefined) report.add(flow, metric, value, meta)
}

test.beforeAll(async ({ browser }) => {
  contextA = await browser.newContext()
  contextB = await browser.newContext()
  pageA = await contextA.newPage()
  pageB = await contextB.newPage()
})

test.afterAll(async () => {
  try {
    const result = report.write({
      baseURL: process.env.NYX_STACK_BASE_URL || 'http://localhost:8080',
      webMode: 'production',
      browser: 'chromium',
      decryptBatchMessages: DECRYPT_BATCH_MESSAGES
    })
    console.log(formatPerfSummary(result.summary))
    console.log(`Perf report written to ${result.path}`)
  } finally {
    await contextA?.close().catch(() => {})
    await contextB?.close().catch(() => {})
  }
})

test('cold landing -> public shell ready', async ({ browser }) => {
  const context = await browser.newContext()
  const page = await context.newPage()
  const startedAt = Date.now()
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('textbox', { name: /Username/i })).toBeVisible({ timeout: 60_000 })
  report.add('cold-landing', 'wall.login-shell-visible', Date.now() - startedAt)
  const snapshot = await readPerfSnapshot(page)
  for (const [name, entries] of Object.entries(snapshot.measures)) {
    if (name.startsWith('boot:')) {
      for (const entry of entries) report.add('cold-landing', name, entry.duration)
    }
  }
  if (snapshot.navigation) {
    report.add(
      'cold-landing',
      'navigation.domContentLoaded',
      snapshot.navigation.domContentLoadedEventEnd
    )
    report.add('cold-landing', 'navigation.loadEventEnd', snapshot.navigation.loadEventEnd)
  }
  await context.close()
})

test('register with PoW, then login with KDF split from network', async () => {
  test.setTimeout(420_000)

  await registerPerfUser(pageA, aliceName, aliceUsername)
  const registered = await readPerfSnapshot(pageA)
  for (const metric of ['register:total', 'register:kdf', 'register:network', 'register:pow']) {
    await recordLatest('register', metric, registered)
  }

  // Keep the local encrypted keys (IndexedDB/OPFS) but clear the browser session so
  // the real /login form runs the password KDF unlock path.
  await pageA.evaluate(() => localStorage.removeItem('user'))
  await contextA.clearCookies()
  await pageA.goto('/login')
  await expect(pageA.getByRole('textbox', { name: /Username/i })).toBeVisible({ timeout: 60_000 })

  await pageA.getByRole('textbox', { name: /Username/i }).fill(aliceUsername)
  await pageA.getByRole('textbox', { name: /Password/i }).fill(PASSWORD)
  await pageA.getByRole('button', { name: /Login/i }).first().click()
  await expect(pageA.locator('#global-search-input')).toBeVisible({ timeout: 180_000 })
  await dismissOnboardingTour(pageA)

  const loggedIn = await readPerfSnapshot(pageA)
  for (const metric of [
    'login:total',
    'login:prepare',
    'login:kdf',
    'login:network',
    'auth:bootstrap',
    'conversations:load'
  ]) {
    await recordLatest('login', metric, loggedIn)
  }

  await registerUser(pageB, bobName, bobUsername)
  await expect(pageB.locator('#global-search-input')).toBeVisible({ timeout: 60_000 })
})

test('open chat, send message, peer receives via realtime mailbox wake', async () => {
  test.setTimeout(360_000)

  await pageA.bringToFront()
  await searchAndOpenUser(pageA, bobUsername)

  const warmup = `perf-warmup-${stamp}`
  await sendChatMessage(pageA, warmup)
  await expect(pageA.locator('main').getByText(warmup, { exact: false }).first()).toBeVisible({
    timeout: 15_000
  })

  await pageB.bringToFront()
  await acceptMessageRequestIfShown(pageB, 60_000)
  await expectPeerReceivesMessage(pageB, warmup, 60_000)
  await expect(pageB.locator(MESSAGE_INPUT).first()).toBeVisible({ timeout: 30_000 })

  await pageA.bringToFront()
  const beforeA = await readPerfSnapshot(pageA)
  const beforeB = await readPerfSnapshot(pageB)
  const message = `perf-send-${stamp}`
  const startedAt = Date.now()
  await sendChatMessage(pageA, message)
  await expect(pageA.locator('main').getByText(message, { exact: false }).first()).toBeVisible({
    timeout: 10_000
  })
  await expect
    .poll(async () => (await readPerfSnapshot(pageA)).measures['flow:send-relay']?.length ?? 0, {
      timeout: 20_000
    })
    .toBeGreaterThan(beforeA.measures['flow:send-relay']?.length ?? 0)
  const afterA = await readPerfSnapshot(pageA)
  report.addMeasures('send', beforeA, afterA, ['flow:send-optimistic', 'flow:send-relay'])

  await pageB.bringToFront()
  await expect(pageB.locator('main').getByText(message, { exact: false }).first()).toBeVisible({
    timeout: 20_000
  })
  const peerRenderedAt = Date.now()
  const afterB = await readPerfSnapshot(pageB)

  report.add('send', 'wall.send-to-peer-render', peerRenderedAt - startedAt)
  report.addMeasures('peer-receive', beforeB, afterB, ['incoming:decrypt', 'mailbox:poll'])

  const pollMarks = newMarkTimes(beforeB, afterB, 'mailbox:poll:start')
  const decryptEnd = newMarkTimes(beforeB, afterB, 'incoming:decrypt:end')
  expect(
    pollMarks.length,
    'peer must receive the message through mailbox polling without an account-bound wake socket'
  ).toBeGreaterThan(0)
  if (decryptEnd.length > 0) {
    const decryptAt = decryptEnd[decryptEnd.length - 1]!
    const pollAt = [...pollMarks].reverse().find((time) => time <= decryptAt)
    if (pollAt !== undefined) {
      report.add('peer-receive', 'mailbox-poll-to-decrypt', decryptAt - pollAt)
    }
  }
})

test('PIR/OHTTP user search (measured separately from local search)', async () => {
  test.setTimeout(180_000)
  await pageA.bringToFront()
  const input = pageA.locator('#global-search-input')
  await expect(input).toBeVisible({ timeout: 30_000 })
  const before = await readPerfSnapshot(pageA)
  await input.fill(bobUsername)
  await expect(
    pageA
      .getByRole('button')
      .filter({ hasText: `@${bobUsername}` })
      .first()
  ).toBeVisible({ timeout: 60_000 })
  const after = await readPerfSnapshot(pageA)
  report.addMeasures('search-user', before, after, [
    'search:user:total',
    'search:user:backend',
    'search:user:oprf',
    'search:user:pir'
  ])
  await input.fill('')
})

test('old session unlock -> list -> first message, decrypt batch N, local search', async () => {
  test.setTimeout(420_000)

  await pageB.bringToFront()
  await expect(pageB.locator(MESSAGE_INPUT).first()).toBeVisible({ timeout: 30_000 })
  const batchTexts: string[] = []
  for (let index = 0; index < DECRYPT_BATCH_MESSAGES; index++) {
    const text = `perf-batch-${stamp}-${index}`
    batchTexts.push(text)
    await sendChatMessage(pageB, text)
    await expect(pageB.locator('main').getByText(text, { exact: false }).first()).toBeVisible({
      timeout: 15_000
    })
    await pageB.waitForTimeout(120)
  }
  const lastText = batchTexts[batchTexts.length - 1]!

  await pageA.bringToFront()
  await expect(pageA.locator('main').getByText(lastText, { exact: false }).first()).toBeVisible({
    timeout: 60_000
  })
  await pageA.waitForTimeout(1500)

  const reloadStartedAt = Date.now()
  await pageA.reload({ waitUntil: 'domcontentloaded' })
  await expect(pageA.locator('#global-search-input')).toBeVisible({ timeout: 90_000 })
  await expect(pageA.locator('main').getByText(lastText, { exact: false }).first()).toBeVisible({
    timeout: 90_000
  })
  report.add('old-session', 'wall.reload-to-first-message', Date.now() - reloadStartedAt)

  const afterReload = await readPerfSnapshot(pageA)
  for (const metric of [
    'auth:bootstrap',
    'conversations:load',
    'messages:load',
    'messages:vault-decrypt'
  ]) {
    await recordLatest('old-session', metric, afterReload, {
      batchMessages: DECRYPT_BATCH_MESSAGES
    })
  }

  const beforeSearch = await readPerfSnapshot(pageA)
  await pageA.getByRole('button', { name: /Search messages in this conversation/i }).click()
  const localSearch = pageA.locator('#message-search')
  await expect(localSearch).toBeVisible({ timeout: 15_000 })
  await localSearch.fill('perf-batch')
  await expect(pageA.locator('div.absolute.top-12 button').first()).toBeVisible({
    timeout: 30_000
  })
  const afterSearch = await readPerfSnapshot(pageA)
  report.addMeasures('search-local', beforeSearch, afterSearch, ['search:local'])
})
