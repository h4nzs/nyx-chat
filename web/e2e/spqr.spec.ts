// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, Page } from '@playwright/test'
import {
  registerUser,
  openDirectChatWith,
  sendChatMessage,
  expectPeerReceivesMessage
} from './helpers/registration'

interface WireHeader {
  v: unknown
  hasKemPk: boolean
  hasBraidFrames: boolean
}

async function waitForCapabilities(page: Page, timeoutMs = 30000): Promise<string[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const state = (await page.evaluate(async () => {
        // @ts-ignore — absolute Vite dev-server path (runtime-only)
        const tc = await import('/src/lib/transportClient.ts')
        return { done: tc.isCapabilityNegotiationDone(), caps: tc.getNegotiatedCapabilities() }
      })) as { done: boolean; caps: string[] }
      if (state.done) {
        if (state.caps.length > 0) return state.caps
        break
      }
      await page.waitForTimeout(250)
    }
    if (attempt === 0) await page.reload({ waitUntil: 'domcontentloaded' })
  }
  return []
}

test.describe('Ratchet v2 (braid SPQR)', () => {
  test.setTimeout(300000)

  test('all messages are v2 and both sides can read them', async ({ page, browser }) => {
    const usernameA = `sqra_${Date.now()}`
    const usernameB = `sqrb_${Date.now()}`

    await registerUser(page, 'Alice SPQR', usernameA)

    const contextB = await browser.newContext()
    const pageB = await contextB.newPage()
    await registerUser(pageB, 'Bob SPQR', usernameB)

    const caps = await waitForCapabilities(page)
    test.skip(
      !caps.includes('spqr-ratchet'),
      `relay does not advertise spqr-ratchet (negotiated: ${JSON.stringify(caps)})`
    )

    await page.bringToFront()
    await page.waitForTimeout(3000)
    await openDirectChatWith(page, usernameB, 20000)

    const messageA1 = `SPQR-a1-${Date.now()}`
    await sendChatMessage(page, messageA1)
    await expect(page.locator(`text=${messageA1}`).first()).toBeVisible({ timeout: 20000 })

    await pageB.bringToFront()
    await expectPeerReceivesMessage(pageB, messageA1, 40000)

    const messageB1 = `SPQR-b1-${Date.now()}`
    await sendChatMessage(pageB, messageB1)
    await expect(pageB.locator(`text=${messageB1}`).first()).toBeVisible({ timeout: 20000 })

    await page.bringToFront()
    await expectPeerReceivesMessage(page, messageB1, 40000)

    await page.bringToFront()
    const wire = (await page.evaluate(async () => {
      // @ts-ignore — absolute Vite dev-server path (runtime-only)
      const { useConversationStore } = await import('/src/store/conversation.ts')
      const conversations = useConversationStore.getState().conversations as { id: string }[]
      const conversation = conversations[0]
      if (!conversation) return { error: 'NO_CONVERSATION' as const, headers: [] }

      // @ts-ignore — absolute Vite dev-server path (runtime-only)
      const { conversationFetch } = await import('/src/lib/conversationAuth.ts')
      let payload: unknown
      try {
        payload = (await conversationFetch(
          conversation.id,
          `/api/messages/${conversation.id}?limit=50`
        )) as unknown
      } catch (error) {
        return { error: String(error) as string, headers: [] }
      }
      const list = Array.isArray(payload)
        ? payload
        : ((payload as { items?: unknown[] }).items ?? [])

      const headers = list.flatMap((message) => {
        const content = (message as { content?: unknown }).content
        if (typeof content !== 'string') return []
        try {
          const parsed = JSON.parse(content) as {
            dr?: { v?: unknown; kemPk?: unknown; b?: unknown }
          }
          const dr = parsed.dr
          if (!dr) return []
          return [
            {
              v: dr.v ?? null,
              hasKemPk: typeof dr.kemPk === 'string',
              hasBraidFrames: Array.isArray(dr.b)
            }
          ]
        } catch {
          return []
        }
      })

      return { error: null, headers }
    })) as { error: string | null; headers: WireHeader[] }

    expect(wire.error, `failed to read envelope: ${wire.error}`).toBeNull()
    expect(wire.headers.length).toBeGreaterThanOrEqual(2)

    for (const header of wire.headers) {
      expect(header, 'header is not v2 — the v1 path must not be written again').toMatchObject({
        v: 2,
        hasBraidFrames: true,
        hasKemPk: false
      })
    }

    await contextB.close()
  })
})
