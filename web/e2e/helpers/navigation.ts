// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { expect, Page } from '@playwright/test'

export async function closeTourIfVisible(page: Page, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const tour = page
      .getByRole('dialog')
      .filter({ hasText: /Quick Tour/i })
      .first()
    if (await tour.isVisible().catch(() => false)) {
      await tour
        .getByRole('button', { name: /Close modal/i })
        .first()
        .click({ force: true })
      await expect(tour).toBeHidden({ timeout: 15000 })
      return
    }
    await page.waitForTimeout(500)
  }
}

export async function openSettingsSection(page: Page, sectionLabel: RegExp): Promise<void> {
  await closeTourIfVisible(page)
  await page
    .getByRole('link', { name: /^Settings$/i })
    .first()
    .click()
  await expect(page).toHaveURL(/\/settings$/, { timeout: 20000 })
  await page.getByRole('button', { name: sectionLabel }).first().click()
}
