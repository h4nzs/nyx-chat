// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { expect, Page } from '@playwright/test'

const tourHandlerInstalled = new WeakSet<Page>()

export const TRUST_STEP_TIMEOUT_MS = 180_000

export async function dismissModalCloseButton(page: Page, timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const buttons = page.locator(
      'button[aria-label="Close modal"], button[aria-label="Close"], button:has-text("×")'
    )
    const count = await buttons.count().catch(() => 0)
    for (let index = count - 1; index >= 0; index--) {
      const btn = buttons.nth(index)
      if (!(await btn.isVisible().catch(() => false))) continue
      try {
        await btn.click({ force: true, timeout: 1500 })
        await page.waitForTimeout(350)
        return true
      } catch {}
    }
    await page.waitForTimeout(250)
  }
  return false
}

export async function dismissOnboardingTour(page: Page, timeoutMs = 45000): Promise<void> {
  const tour = page
    .getByRole('dialog')
    .filter({ hasText: /Quick Tour/i })
    .first()
  if (!tourHandlerInstalled.has(page)) {
    tourHandlerInstalled.add(page)
    await page.addLocatorHandler(
      tour,
      async () => {
        await page
          .getByRole('button', { name: /Close modal/i })
          .first()
          .click({ force: true })
          .catch(() => {})
        await expect(tour)
          .toBeHidden({ timeout: 15000 })
          .catch(() => {})
      },
      { noWaitAfter: true }
    )
  }

  if (!(await tour.isVisible().catch(() => false))) return
  await page
    .getByRole('button', { name: /Close modal/i })
    .first()
    .click({ force: true })
  await expect(tour).toBeHidden({ timeout: timeoutMs })
}

async function fillStable(locator: import('@playwright/test').Locator, value: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await locator.fill(value)
    try {
      await expect(locator).toHaveValue(value, { timeout: 3000 })
      return
    } catch {}
  }
  await expect(locator).toHaveValue(value, { timeout: 5000 })
}

export async function registerUser(
  page: Page,
  displayName: string,
  username: string
): Promise<void> {
  await walkOnboarding(page, displayName, username, false)
}

export async function registerUserWithPhrase(
  page: Page,
  displayName: string,
  username: string
): Promise<string> {
  return walkOnboarding(page, displayName, username, true)
}

async function walkOnboarding(
  page: Page,
  displayName: string,
  username: string,
  capturePhrase: boolean
): Promise<string> {
  let phrase = ''
  await page.goto('/register')
  const engineInfo = await page
    .evaluate(() =>
      JSON.stringify({
        userAgent: navigator.userAgent,
        crossOriginIsolated,
        sharedArrayBuffer: typeof SharedArrayBuffer,
        opfs: typeof navigator.storage?.getDirectory,
        serviceWorker: 'serviceWorker' in navigator
      })
    )
    .catch(() => null)
  if (engineInfo) console.log('[engine]', engineInfo)
  const initButton = page.getByRole('button', { name: /Initialize Identity/i })
  for (let attempt = 1; ; attempt++) {
    try {
      await expect(initButton).toBeEnabled({ timeout: 45000 })
      break
    } catch (error) {
      if (attempt >= 3) throw error
      await page.reload({ waitUntil: 'domcontentloaded' })
    }
  }

  await fillStable(page.getByRole('textbox', { name: /Display Name/i }), displayName)
  await fillStable(page.getByRole('textbox', { name: /Username/i }), username)
  await fillStable(page.getByRole('textbox', { name: /Password/i }), 'StrongPass123!')
  await page.getByRole('button', { name: /Initialize Identity/i }).click()

  await page
    .getByRole('button', { name: /Skip for now/i })
    .waitFor({ state: 'visible', timeout: TRUST_STEP_TIMEOUT_MS })
  await page.getByRole('button', { name: /Skip for now/i }).click()

  await page
    .getByRole('button', { name: /Acknowledge/i })
    .waitFor({ state: 'visible', timeout: 20000 })
  await page.getByRole('button', { name: /Acknowledge/i }).click()

  if (capturePhrase) {
    await page.getByTestId('recovery-reveal').click()
    const words = page.getByTestId('recovery-phrase-word')
    await expect(words.first()).toBeVisible({ timeout: 15000 })
    const count = await words.count()
    const parts: string[] = []
    for (let i = 0; i < count; i++) parts.push((await words.nth(i).innerText()).trim())
    phrase = parts.join(' ')
  }
  await page
    .getByRole('button', { name: /Sequence Recorded/i })
    .waitFor({ state: 'visible', timeout: 20000 })
  await page.getByRole('button', { name: /Sequence Recorded/i }).click()

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await dismissModalCloseButton(page, 15000))) break
    await page.waitForTimeout(500)
  }

  const skipSystemInitBtn = page.getByRole('button', { name: /Skip for now/i })
  try {
    await skipSystemInitBtn.waitFor({ state: 'visible', timeout: 15000 })
    await skipSystemInitBtn.click()
    await skipSystemInitBtn.waitFor({ state: 'hidden', timeout: 5000 })
  } catch {
    console.log('System Init modal skipped or not found')
  }

  await expect(page.getByRole('heading', { name: /System Ready/i })).toBeVisible({ timeout: 30000 })

  await dismissOnboardingTour(page)
  return phrase
}

export async function registerUserViaBiometric(page: Page, displayName: string, username: string) {
  await page.goto('/register')
  await expect(page.getByRole('button', { name: /Initialize Identity/i })).toBeEnabled({
    timeout: 60000
  })

  await fillStable(page.getByRole('textbox', { name: /Display Name/i }), displayName)
  await fillStable(page.getByRole('textbox', { name: /Username/i }), username)
  await fillStable(page.getByRole('textbox', { name: /Password/i }), 'StrongPass123!')
  await page.getByRole('button', { name: /Initialize Identity/i }).click()

  const skipTrustBtn = page.getByRole('button', { name: /Skip for now/i })
  await skipTrustBtn.waitFor({ state: 'visible', timeout: TRUST_STEP_TIMEOUT_MS })
  await skipTrustBtn.click()

  await page
    .getByRole('button', { name: /Acknowledge/i })
    .waitFor({ state: 'visible', timeout: 20000 })
  await page.getByRole('button', { name: /Acknowledge/i }).click()
  const closeRecoveryBtn = page.getByRole('button', { name: /close modal/i }).first()
  await expect(closeRecoveryBtn).toBeVisible({ timeout: 5000 })
  await closeRecoveryBtn.click()

  const skipSystemInitBtn = page.getByRole('button', { name: /Skip for now/i })
  try {
    await skipSystemInitBtn.waitFor({ state: 'visible', timeout: 10000 })
    await skipSystemInitBtn.click()
    await skipSystemInitBtn.waitFor({ state: 'hidden', timeout: 5000 })
  } catch {
    console.log('System Init modal skipped or not found')
  }

  await expect(page.getByRole('heading', { name: /System Ready/i })).toBeVisible({ timeout: 15000 })

  await dismissOnboardingTour(page)
}

export async function supportsWebTransport(
  page: Page,
  { navigateToAppOrigin = false }: { navigateToAppOrigin?: boolean } = {}
): Promise<boolean> {
  if (navigateToAppOrigin) {
    await page.goto('/')
  }
  return page.evaluate(() => typeof WebTransport !== 'undefined')
}

export async function openDirectChatWith(
  page: Page,
  peerUsername: string,
  searchTimeoutMs = 15000
): Promise<void> {
  const searchInput = page.getByRole('textbox', { name: /search/i }).first()
  await searchInput.waitFor({ state: 'visible', timeout: searchTimeoutMs })
  await searchInput.click()
  await searchInput.fill(peerUsername)

  const searchResult = page.locator(`text=${peerUsername}`).first()
  const pirE2E = process.env.NYX_E2E_PIR === '1'
  if (pirE2E) {
    const settleMs = Number(process.env.NYX_E2E_PIR_SETTLE_MS ?? '7000')
    await page.waitForTimeout(settleMs)
  }
  if (pirE2E) {
    const deadline = Date.now() + 60000
    while (Date.now() < deadline) {
      await searchInput.press('Enter')
      try {
        await expect(searchResult).toBeVisible({ timeout: 4000 })
        break
      } catch {
        await page.waitForTimeout(2500)
      }
    }
  } else {
    await searchInput.press('Enter')
  }
  await expect(searchResult).toBeVisible({ timeout: 30000 })
  await searchResult.click()
}

export async function sendChatMessage(page: Page, text: string): Promise<void> {
  const messageInput = page.locator('main form input[type="text"], main form textarea').first()
  await expect(messageInput).toBeVisible({ timeout: 10000 })
  await messageInput.fill(text)
  await messageInput.press('Enter')
}

export async function acceptMessageRequestIfShown(page: Page, timeoutMs = 15000): Promise<void> {
  const accept = page.getByRole('button', { name: /^Accept$/i }).first()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await accept.isVisible().catch(() => false)) {
      await accept.click()
      return
    }
    await page.waitForTimeout(250)
  }
}

export async function expectPeerReceivesMessage(
  page: Page,
  text: string,
  timeoutMs = 15000
): Promise<void> {
  const preview = page.getByRole('complementary').getByText(text, { exact: false }).first()
  const accept = page.getByRole('button', { name: /^Accept$/i }).first()
  const settleDeadline = Date.now() + timeoutMs
  while (Date.now() < settleDeadline) {
    if (await preview.isVisible().catch(() => false)) break
    if (await accept.isVisible().catch(() => false)) {
      await accept.click().catch(() => undefined)
      break
    }
    await page.waitForTimeout(250)
  }
  try {
    await expect(preview).toBeVisible({ timeout: timeoutMs })
  } catch (error) {
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(preview)
      .toBeVisible({ timeout: timeoutMs })
      .catch(() => {
        throw error
      })
  }
  const bubble = page.locator('main').getByText(text, { exact: false }).first()
  if (!(await bubble.isVisible())) {
    await preview.click({ timeout: 10000 }).catch(() => undefined)
  }
  await expect(bubble).toBeVisible({ timeout: timeoutMs })
}
