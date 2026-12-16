// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { registerUserWithPhrase } from './helpers/registration'

test.describe('Backup & restore .nyxbak', () => {
  test.setTimeout(600000)

  test('export from Settings then restore with the same phrase', async ({ page }) => {
    const username = `backup_${Date.now()}`
    const phrase = await registerUserWithPhrase(page, 'Backup User', username)
    expect(phrase.split(/\s+/).length, 'recovery phrase must have 12 words').toBeGreaterThanOrEqual(
      12
    )

    await page
      .getByRole('link', { name: /settings/i })
      .first()
      .click()
    await expect(page).toHaveURL(/\/settings/, { timeout: 60000 })
    const exportButton = page.getByTestId('settings-export-backup')
    await expect(exportButton).toBeVisible({ timeout: 90000 })
    await exportButton.click()

    const createButton = page.getByTestId('backup-export-create')
    await expect(createButton).toBeVisible({ timeout: 15000 })

    const downloadPromise = page.waitForEvent('download', { timeout: 240000 })
    await createButton.click()
    const download = await downloadPromise
    const filePath = test.info().outputPath(`nyx-backup-${Date.now()}.nyxbak`)
    await download.saveAs(filePath)

    const bytes = await readFile(filePath)
    expect(bytes.subarray(0, 4).toString('latin1'), 'archive magic').toBe('NYXB')
    expect(bytes.length, 'archive must exceed the 32-byte header').toBeGreaterThan(32)

    await expect(page.getByTestId('backup-export-result')).toBeVisible({ timeout: 60000 })

    await page
      .getByRole('button', { name: /close|tutup/i })
      .last()
      .click()
    await expect(createButton).toBeHidden({ timeout: 15000 })

    await page.getByTestId('settings-restore-backup').click()
    await page.getByTestId('nyxbak-file-input').setInputFiles(filePath)
    await page.getByTestId('backup-restore-phrase').fill(phrase)
    await page.getByTestId('backup-restore-submit').click()

    await expect(page.getByText(/dipulihkan|restored/i).first()).toBeVisible({ timeout: 300000 })

    await expect
      .poll(() => new URL(page.url()).pathname, { timeout: 60000 })
      .toMatch(/^\/(chat|login|register)?$/)
  })
})
