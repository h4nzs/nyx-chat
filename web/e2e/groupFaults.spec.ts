// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, Browser, type Route } from '@playwright/test'
import { dismissOnboardingTour, registerUser, sendChatMessage } from './helpers/registration'

const ROTATE_BUTTON = /Rotate Encryption Keys Now/i
const ROTATED_TOAST = /Encryption keys rotated successfully/i
const ROTATE_FAILED_TOAST = /Key rotation failed/i

async function openGroup(page: import('@playwright/test').Page, groupName: string) {
  const row = page.getByRole('button').filter({ hasText: groupName }).first()
  await expect(row).toBeVisible({ timeout: 120000 })
  await dismissOnboardingTour(page)
  await row.click()
  await expect(page.locator('main').getByText(groupName).first()).toBeVisible({ timeout: 30000 })
}

async function openRotateButton(page: import('@playwright/test').Page, groupName: string) {
  const identityPlate = page
    .locator('main')
    .getByRole('button')
    .filter({ hasText: groupName })
    .first()
  await expect(identityPlate).toBeVisible({ timeout: 30000 })
  await identityPlate.click()
  const rotate = page.getByRole('button', { name: ROTATE_BUTTON })
  await expect(rotate).toBeVisible({ timeout: 30000 })
  return rotate
}

async function waitForComposer(page: import('@playwright/test').Page) {
  const composer = page
    .locator('textarea[placeholder*="essage"], input[placeholder*="essage"]')
    .first()
  await expect(composer).toBeVisible({ timeout: 120000 })
  await expect(composer).toBeEnabled({ timeout: 120000 })
}

test.describe('Group era (fault injection)', () => {
  test.setTimeout(900000)

  test('rotation fails while the network is down, reload mid-rotation, and mailbox held', async ({
    browser
  }: {
    browser: Browser
  }) => {
    const run = Date.now()
    const adminUsername = `fault_admin_${run}`
    const memberUsername = `fault_member_${run}`
    const groupName = `Fault Group ${run}`
    const era1 = `fault-era1-${run}`
    const afterOffline = `fault-offline-${run}`
    const afterReload = `fault-reload-${run}`
    const afterKeyDelay = `fault-keydelay-${run}`

    const adminCtx = await browser.newContext()
    const memberCtx = await browser.newContext()
    const admin = await adminCtx.newPage()
    const member = await memberCtx.newPage()
    admin.setDefaultTimeout(60000)
    member.setDefaultTimeout(60000)
    admin.on('console', (m) => {
      const text = m.text()
      if (/\[Transport\]|Refresh attempt|Bootstrap failed|GROUP_AUTH_REQUIRED/.test(text)) {
        console.log(`[admin console:${m.type()}] ${text.slice(0, 300)}`)
      }
    })

    try {
      await registerUser(admin, 'Fault Admin', adminUsername)
      await registerUser(member, 'Fault Member', memberUsername)

      const newGroup = admin.getByRole('button', { name: 'New Group' })
      await expect(newGroup).toBeVisible({ timeout: 60000 })
      await newGroup.click()
      const groupNameInput = admin.getByPlaceholder(/Group Name/i)
      await expect(groupNameInput).toBeVisible({ timeout: 60000 })
      await groupNameInput.fill(groupName)
      await admin.getByPlaceholder(/Search users/i).fill(memberUsername)
      const candidate = admin.locator(`text=${memberUsername}`).first()
      await expect(candidate).toBeVisible({ timeout: 60000 })
      await candidate.click()
      await admin.getByRole('button', { name: /^Create Group$/ }).click()
      await expect(admin.locator('main').getByText(groupName).first()).toBeVisible({
        timeout: 120000
      })

      await sendChatMessage(admin, era1)
      await openGroup(member, groupName)
      await expect(member.locator(`text=${era1}`).first()).toBeVisible({ timeout: 120000 })

      const rotateOffline = await openRotateButton(admin, groupName)
      await adminCtx.setOffline(true)
      await rotateOffline.click()
      await expect(admin.locator(`text=${ROTATE_FAILED_TOAST}`).first()).toBeVisible({
        timeout: 120000
      })
      await adminCtx.setOffline(false)
      await admin.waitForFunction(() => navigator.onLine, undefined, { timeout: 60000 })
      await admin.keyboard.press('Escape')
      await expect(rotateOffline).toBeHidden({ timeout: 30000 })

      await waitForComposer(admin)
      await sendChatMessage(admin, afterOffline)
      await expect(member.locator(`text=${afterOffline}`).first()).toBeVisible({ timeout: 180000 })

      const rotateReload = await openRotateButton(admin, groupName)
      await rotateReload.click()
      await admin.reload()
      await openGroup(admin, groupName)
      await expect(admin.locator(`text=${era1}`).first()).toBeVisible({ timeout: 180000 })

      await waitForComposer(admin)
      await sendChatMessage(admin, afterReload)
      await expect(member.locator(`text=${afterReload}`).first()).toBeVisible({ timeout: 180000 })

      let heldPulls = 0
      let releasePull!: () => void
      const pullGate = new Promise<void>((resolve) => {
        releasePull = resolve
      })
      // OHTTP wraps the pull in an encrypted relay POST, so hold both paths.
      const pullRoutes = [/\/api\/mailbox\/pull$/, /\/api\/ohttp\/relay(?:-[ab])?$/]
      const holdPull = async (route: Route) => {
        heldPulls += 1
        await pullGate
        await route.continue()
      }
      for (const pattern of pullRoutes) await member.context().route(pattern, holdPull)

      const rotateDelay = await openRotateButton(admin, groupName)
      await rotateDelay.click()
      await expect(admin.locator(`text=${ROTATED_TOAST}`).first()).toBeVisible({ timeout: 180000 })
      await admin.keyboard.press('Escape')
      await expect(rotateDelay).toBeHidden({ timeout: 30000 })
      await waitForComposer(admin)
      await sendChatMessage(admin, afterKeyDelay)

      await expect.poll(() => heldPulls, { timeout: 60000 }).toBeGreaterThan(0)
      await expect(member.locator('main').getByText(afterKeyDelay)).toHaveCount(0)
      releasePull()
      await expect(member.locator('main').getByText(afterKeyDelay).first()).toBeVisible({
        timeout: 120000
      })
      await member.waitForTimeout(6000)
      await expect(member.locator('main').getByText(afterKeyDelay)).toHaveCount(1)
      for (const pattern of pullRoutes) await member.context().unroute(pattern, holdPull)

      const rotateRecover = await openRotateButton(admin, groupName)
      await rotateRecover.click()
      await expect(admin.locator(`text=${ROTATED_TOAST}`).first()).toBeVisible({ timeout: 180000 })
    } finally {
      await Promise.all([adminCtx.close(), memberCtx.close()])
    }
  })
})
