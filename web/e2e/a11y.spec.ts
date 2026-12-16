// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { registerUser } from './helpers/registration'

async function scan(page: import('@playwright/test').Page, label: string, include?: string) {
  const builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
  if (include) builder.include(include)
  const results = await builder.analyze()

  const blocking = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical'
  )

  for (const violation of blocking) {
    const targets = violation.nodes.map((node) => node.target.join(' ')).join(' | ')
    console.error(
      `[a11y] ${label}: ${violation.id} (${violation.impact}) — ${violation.help} ` +
        `(${violation.nodes.length} node: ${targets})`
    )
  }

  expect(
    blocking.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      nodes: violation.nodes.slice(0, 3).map((node) => ({
        target: node.target.join(' '),
        html: node.html.slice(0, 200)
      }))
    })),
    `${label} must have no serious/critical a11y violations`
  ).toEqual([])
}

test.describe('Accessibility (axe)', () => {
  test('login page has no serious/critical violations', async ({ page }) => {
    test.setTimeout(90000)
    await page.goto('/login')
    await expect(page.locator('form')).toBeVisible({ timeout: 70000 })
    await page.waitForTimeout(500)
    await scan(page, 'login')
  })

  test('landing/registration page has no serious/critical violations', async ({ page }) => {
    await page.goto('/register')
    await expect(page.locator('h1, h2').first()).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(500)
    await scan(page, page.url().includes('/register') ? 'register' : 'landing')
  })

  test('settings page (signed-in) has no serious/critical violations', async ({ page }) => {
    test.setTimeout(240000)
    await registerUser(page, 'A11y Settings User', `a11y_settings_${Date.now()}`)
    await page
      .getByRole('link', { name: /settings/i })
      .first()
      .click()
    await expect(page).toHaveURL(/\/settings/, { timeout: 60000 })
    await expect(page.getByTestId('settings-export-backup')).toBeVisible({ timeout: 90000 })
    await page.waitForTimeout(500)
    await scan(page, 'settings')

    await page
      .getByRole('button', { name: /encryption keys/i })
      .first()
      .click()
    await expect(page).toHaveURL(/\/settings\/keys/, { timeout: 60000 })
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 60000 })
    await page.waitForTimeout(500)
    await scan(page, 'settings-keys')

    await page.goBack()
    await expect(page.getByTestId('settings-export-backup')).toBeVisible({ timeout: 60000 })
    await page
      .getByRole('button', { name: /active sessions/i })
      .first()
      .click()
    await expect(page).toHaveURL(/\/settings\/sessions/, { timeout: 60000 })
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 60000 })
    await page.waitForTimeout(500)
    await scan(page, 'settings-sessions')

    await page.goBack()
    await expect(page.getByTestId('settings-export-backup')).toBeVisible({ timeout: 60000 })
    await page.getByTestId('settings-restore-backup').click()
    const restoreDialog = page.getByRole('dialog')
    await expect(restoreDialog).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(500)
    await scan(page, 'settings-restore-modal', 'dialog[open]')
    await page.keyboard.press('Escape')
    await expect(restoreDialog).toHaveCount(0, { timeout: 10000 })

    await page.evaluate(async () => {
      // @ts-ignore — absolute Vite dev-server path (runtime-only)
      const { useModalStore } = await import('/src/store/modal.ts')
      useModalStore.getState().showPasswordPrompt(() => {})
    })
    const passwordDialog = page.getByRole('dialog')
    await expect(passwordDialog).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(500)
    await scan(page, 'password-prompt', 'dialog[open]')
    await page.keyboard.press('Escape')
    await expect(passwordDialog).toHaveCount(0, { timeout: 10000 })

    await page
      .locator('input[type="file"]')
      .first()
      .setInputFiles({
        name: 'a11y-avatar.png',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64'
        )
      })
    const cropDialog = page.getByRole('dialog')
    await expect(cropDialog).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(800)
    await scan(page, 'avatar-cropper', 'dialog[open]')
    await page.keyboard.press('Escape')
    await expect(cropDialog).toHaveCount(0, { timeout: 10000 })
  })

  test('chat, privacy status, and story modal (signed-in) have no serious/critical violations', async ({
    page
  }) => {
    test.setTimeout(300000)
    await registerUser(page, 'A11y Session User', `a11y_session_${Date.now()}`)

    await expect(page.getByText('Your Story', { exact: true }).last()).toBeVisible({
      timeout: 60000
    })
    await page.waitForTimeout(500)
    await scan(page, 'chat')

    await page.evaluate(async () => {
      // @ts-ignore — absolute Vite dev-server path (runtime-only)
      const { useContextMenuStore } = await import('/src/store/contextMenu.ts')
      useContextMenuStore
        .getState()
        .openMenu(new MouseEvent('contextmenu', { clientX: 240, clientY: 240 }), [
          { label: 'A11y action', onClick: () => {} }
        ])
    })
    const contextMenu = page.getByRole('menu')
    await expect(contextMenu).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(300)
    await scan(page, 'context-menu', '[role="menu"]')
    await page.keyboard.press('Escape')
    await expect(contextMenu).toHaveCount(0, { timeout: 10000 })

    await page
      .getByRole('link', { name: /settings/i })
      .first()
      .click()
    await page.getByRole('button', { name: /privacy self-check/i }).click()
    await expect(page).toHaveURL(/\/settings\/privacy/, { timeout: 60000 })
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 60000 })
    await page.waitForTimeout(800)
    await scan(page, 'privacy')

    await page.goto('/chat')
    await page
      .getByText('Your Story', { exact: true })
      .last()
      .waitFor({ state: 'visible', timeout: 60000 })
    await page.locator('aside button').filter({ hasText: 'Your Story' }).first().click()
    await expect(page.locator('textarea[placeholder*="mind"]')).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(500)
    await scan(page, 'story-modal')
  })

  test('create group, group info, and add participant (signed-in) have no serious/critical violations', async ({
    page
  }) => {
    test.setTimeout(300000)
    const run = Date.now()
    const peerName = 'A11y Group Peer'
    const candidateName = 'A11y Add Candidate'

    await registerUser(page, 'A11y Group Admin', `a11y_group_admin_${run}`)

    await page.evaluate(
      async ({ peerName: first, candidateName: second }) => {
        // @ts-ignore — absolute Vite dev-server path (runtime-only)
        const contacts = await import('/src/lib/contactStore.ts')
        const seed = async (userId: string, alias: string) => {
          await contacts.upsertContact({
            userId,
            conversationId: null,
            encryptedProfile: null,
            alias
          })
        }
        await seed('00000000-0000-4000-8000-000000000001', first)
        await seed('00000000-0000-4000-8000-000000000002', second)
      },
      { peerName, candidateName }
    )

    await page
      .getByRole('button', { name: /new group/i })
      .first()
      .click()
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(800)
    await scan(page, 'group-create')

    const dialog = page.getByRole('dialog')
    const groupTitle = `A11y Group ${run}`
    await dialog.getByPlaceholder(/group name/i).fill(groupTitle)
    await dialog
      .getByRole('button', { name: new RegExp(peerName, 'i') })
      .first()
      .click()
    await dialog.getByRole('button', { name: /^create group$/i }).click()

    const headerPlate = page.locator('main button').filter({ hasText: groupTitle }).first()
    await headerPlate.waitFor({ state: 'visible', timeout: 60000 })
    await headerPlate.click()
    await expect(page.getByRole('button', { name: /add participants/i }).first()).toBeVisible({
      timeout: 30000
    })
    await page.waitForTimeout(800)
    await scan(page, 'group-info', '[data-testid="group-info-panel"]')

    await page
      .getByRole('button', { name: /add participants/i })
      .first()
      .click()
    const addDialog = page.getByRole('dialog').last()
    await expect(addDialog).toBeVisible({ timeout: 30000 })
    await expect(
      addDialog.getByRole('button', { name: new RegExp(candidateName, 'i') }).first()
    ).toBeVisible({ timeout: 30000 })
    await page.waitForTimeout(500)
    await scan(page, 'group-add-participant', 'dialog[open]')
  })
})
