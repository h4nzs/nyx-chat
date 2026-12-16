// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, expect } from '@playwright/test'
import { registerUser } from './helpers/registration'

test.describe('Profile & Identity Settings', () => {
  test('Update profile display name and bio', async ({ page }) => {
    test.setTimeout(150000)
    const username = `profile_${Date.now()}`
    await registerUser(page, 'Old Name', username)

    const settingsLink = page.locator('a[href="/settings"]').first()
    if (await settingsLink.isVisible()) {
      await settingsLink.click()
    } else {
      await page.goto('/settings')
    }

    await page.waitForTimeout(1000)

    const nameField = page
      .locator('input[type="text"]')
      .filter({ hasNot: page.locator('[readonly]') })
      .first()
    await expect(nameField).toBeVisible({ timeout: 10000 })
    await nameField.fill('Updated Ghost Identity')

    const saveBtn = page
      .getByRole('button', { name: /save|update|processing/i })
      .filter({ hasText: /save|update/i })
      .first()
    if (await saveBtn.isVisible()) {
      await saveBtn.click()
    } else {
      await page.locator('button[type="submit"]').first().click()
    }

    await expect(nameField).toHaveValue('Updated Ghost Identity', { timeout: 10000 })

    await expect
      .poll(
        async () => {
          const initials = await page
            .getByText('UG', { exact: true })
            .first()
            .isVisible()
            .catch(() => false)
          return initials
        },
        { timeout: 45000, message: 'Avatar initials "UG" must appear after the profile update' }
      )
      .toBe(true)
  })
})
