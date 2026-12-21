// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { expect } from '@playwright/test'
import { test } from './helpers/engine'
import {
  registerUser,
  openDirectChatWith,
  sendChatMessage,
  expectPeerReceivesMessage
} from './helpers/registration'

const FALLBACK_LOG = /switching to the WebSocket fallback|WebTransport skipped/i

test.describe('Transport fallback (WebTransport → WebSocket)', () => {
  test.setTimeout(300000)

  test('WT fails → WSS, messages still arrive', async ({ page, browser }) => {
    const logs: string[] = []
    page.on('console', (message) => logs.push(message.text()))

    const usernameA = `tfa_${Date.now()}`
    const usernameB = `tfb_${Date.now()}`
    await registerUser(page, 'Alice Fallback', usernameA)

    const contextB = await browser.newContext()
    const pageB = await contextB.newPage()
    await registerUser(pageB, 'Bob Fallback', usernameB)

    const deadline = Date.now() + 60000
    let fellBack = false
    while (!fellBack && Date.now() < deadline) {
      fellBack = logs.some((line) => FALLBACK_LOG.test(line))
      if (!fellBack) await page.waitForTimeout(500)
    }
    test.skip(
      !fellBack,
      'WebTransport is active — the fallback path cannot be triggered in this environment'
    )

    await page.bringToFront()
    await openDirectChatWith(page, usernameB)

    const first = `fallback-1-${Date.now()}`
    await sendChatMessage(page, first)
    // Firefox throttles background tabs; bring the receiver forward before waiting.
    await pageB.bringToFront()
    await expectPeerReceivesMessage(pageB, first, 60000)

    await page.bringToFront()
    const second = `fallback-2-${Date.now()}`
    await sendChatMessage(page, second)
    await pageB.bringToFront()
    await expectPeerReceivesMessage(pageB, second, 60000)

    await contextB.close()
  })
})
