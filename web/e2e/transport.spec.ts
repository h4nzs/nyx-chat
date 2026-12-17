// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect } from '@playwright/test'
import {
  registerUser,
  supportsWebTransport,
  openDirectChatWith,
  sendChatMessage,
  expectPeerReceivesMessage,
  acceptMessageRequestIfShown
} from './helpers/registration'

test.describe('Real-time Transport (WebTransport)', () => {
  test.setTimeout(300000)

  test('send message → receive at peer (end-to-end latency)', async ({ page, browser }) => {
    test.skip(
      !(await supportsWebTransport(page, { navigateToAppOrigin: true })),
      'WebTransport is not available in this environment'
    )

    const usernameA = `wta_${Date.now()}`
    const usernameB = `wtb_${Date.now()}`
    await registerUser(page, 'Alice WT', usernameA)

    const contextB = await browser.newContext()
    const pageB = await contextB.newPage()
    await registerUser(pageB, 'Bob WT', usernameB)

    await page.bringToFront()
    await openDirectChatWith(page, usernameB)

    const warmupMessage = `WT-warmup-${Date.now()}`
    await sendChatMessage(page, warmupMessage)
    await pageB.bringToFront()
    await acceptMessageRequestIfShown(pageB)
    await expect(
      pageB.getByRole('complementary').getByText(warmupMessage, { exact: false }).first()
    ).toBeVisible({ timeout: 60000 })
    await page.bringToFront()

    const testMessage = `WT-latency-${Date.now()}`
    const t0 = Date.now()
    await sendChatMessage(page, testMessage)

    await expect(page.locator(`text=${testMessage}`).first()).toBeVisible({ timeout: 5000 })
    const optimisticMs = Date.now() - t0
    const tOptimistic = Date.now()
    console.log(`[perf] optimistic bubble: ${optimisticMs}ms`)

    await pageB.bringToFront()
    await expect(
      pageB.getByRole('complementary').getByText(testMessage, { exact: false }).first()
    ).toBeVisible({ timeout: 20000 })
    const transportLegMs = Date.now() - tOptimistic
    console.log(
      `[perf] end-to-end receive: ${Date.now() - t0}ms (optimistic ${optimisticMs}ms, relay+decrypt ${transportLegMs}ms)`
    )

    await expectPeerReceivesMessage(pageB, testMessage)

    expect(transportLegMs).toBeLessThan(8000)

    await contextB.close()
  })

  test('unsend: sender deletes → message gone on both sides', async ({ page, browser }) => {
    test.skip(
      !(await supportsWebTransport(page, { navigateToAppOrigin: true })),
      'WebTransport is not available in this environment'
    )

    const usernameA = `wuc_${Date.now()}`
    const usernameB = `wud_${Date.now()}`

    let contextB: Awaited<ReturnType<typeof browser.newContext>> | undefined

    await test.step('register two users', async () => {
      await registerUser(page, 'Alice U', usernameA)
      contextB = await browser.newContext()
      const pageB = await contextB.newPage()
      await registerUser(pageB, 'Bob U', usernameB)
    })

    const contextBReady = contextB!
    const pageB = contextBReady.pages()[0]!

    const testMessage = `WT-unsend-${Date.now()}`

    const inChat = (target: typeof page) => target.locator('main')

    await test.step('send a message and make sure the peer receives it', async () => {
      await page.bringToFront()
      await openDirectChatWith(page, usernameB)
      await sendChatMessage(page, testMessage)
      await expect(inChat(page).locator(`text=${testMessage}`).first()).toBeVisible({
        timeout: 10000
      })
      await pageB.bringToFront()
      await acceptMessageRequestIfShown(pageB)
      await expect(inChat(pageB).locator(`text=${testMessage}`).first()).toBeVisible({
        timeout: 15000
      })
    })

    await test.step('sender deletes through the UI (context menu → Delete → Confirm)', async () => {
      await page.bringToFront()
      await inChat(page)
        .locator(`text=${testMessage}`)
        .first()
        .click({ button: 'right', timeout: 15000 })
      const deleteItem = page.getByRole('menuitem', { name: 'Delete', exact: true }).last()
      await expect(deleteItem).toBeVisible({ timeout: 10000 })
      await deleteItem.click({ timeout: 15000 })
      const confirmButton = page.getByRole('button', { name: 'Confirm', exact: true }).last()
      await expect(confirmButton).toBeVisible({ timeout: 10000 })
      await confirmButton.click({ timeout: 15000 })
    })

    await test.step('message gone at the sender', async () => {
      await expect(inChat(page).locator(`text=${testMessage}`)).toHaveCount(0, { timeout: 15000 })
    })

    await test.step('message gone at the peer (UNSEND signal over WebTransport)', async () => {
      await pageB.bringToFront()
      await expect(inChat(pageB).locator(`text=${testMessage}`)).toHaveCount(0, { timeout: 20000 })
    })

    await contextBReady.close()
  })
})
