// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test, expect, type Browser, type Page } from '@playwright/test'
import { apiFor } from './helpers/api'
import {
  acceptMessageRequestIfShown,
  registerUser,
  openDirectChatWith,
  sendChatMessage
} from './helpers/registration'

const RUN = Date.now()

async function userId(page: Page): Promise<string> {
  const response = await page.request.get('/api/users/me')
  expect(response.status(), 'GET /api/users/me must return 200').toBe(200)
  const body = (await response.json()) as { id?: string }
  if (!body.id) throw new Error('user id missing from /api/users/me')
  return body.id
}

function databaseUrl(): string {
  const raw = (() => {
    if (process.env.NYX_E2E_DATABASE_URL) return process.env.NYX_E2E_DATABASE_URL
    if (process.env.DATABASE_URL) return process.env.DATABASE_URL
    const envFile = readFileSync(resolve(process.cwd(), '../server/.env'), 'utf8')
    const line = envFile.split('\n').find((l) => l.trim().startsWith('DATABASE_URL='))
    if (!line) throw new Error('DATABASE_URL not found in the env or server/.env')
    return line
      .slice(line.indexOf('=') + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
  })()
  const url = new URL(raw)
  url.searchParams.delete('schema')
  return url.toString()
}

function expireStory(storyId: string): void {
  const id = storyId.replace(/'/g, "''")
  const out = execFileSync(
    'psql',
    [
      '-tA',
      '-v',
      'ON_ERROR_STOP=1',
      databaseUrl(),
      '-c',
      `UPDATE "Story" SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 minute' WHERE id = '${id}' RETURNING id`
    ],
    { stdio: 'pipe' }
  )
    .toString()
    .trim()
  if (!out.includes(storyId)) throw new Error(`expiry did not touch the story row ${storyId}`)
}

test.describe('Story', () => {
  test.setTimeout(600000)

  test('posting, key recipients, no key, block, expiry', async ({
    browser
  }: {
    browser: Browser
  }) => {
    const run = String(RUN)
    const storyText = `story-${run}`
    const ctxA = await browser.newContext()
    const ctxB = await browser.newContext()
    const ctxC = await browser.newContext()
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()
    const pageC = await ctxC.newPage()
    for (const page of [pageA, pageB, pageC]) page.setDefaultTimeout(60000)

    try {
      await registerUser(pageA, 'Story Author', `story_a_${run}`)
      await registerUser(pageB, 'Bob Viewer', `story_b_${run}`)
      await registerUser(pageC, 'Story Outsider', `story_c_${run}`)

      const idA = await userId(pageA)
      const idC = await userId(pageC)

      await pageA.bringToFront()
      await openDirectChatWith(pageA, `story_b_${run}`, 20000)
      await sendChatMessage(pageA, `prime-${run}`)
      await pageB.bringToFront()
      await acceptMessageRequestIfShown(pageB)
      const chatFromA = pageB
        .locator('div')
        .filter({ hasText: `prime-${run}` })
        .first()
      await expect(chatFromA).toBeVisible({ timeout: 30000 })
      await chatFromA.click()

      await pageA.bringToFront()
      await pageA
        .locator('aside')
        .getByText('Your Story', { exact: true })
        .locator('..')
        .locator('button')
        .first()
        .click()
      const storyTextarea = pageA.locator('textarea[placeholder*="mind"]')
      await expect(storyTextarea).toBeVisible({ timeout: 15000 })
      await storyTextarea.fill(storyText)
      await pageA.getByRole('button', { name: /Post Story/i }).click()
      await expect(pageA.getByText('Story posted!')).toBeVisible({ timeout: 120000 })

      const storyId = await pageA.evaluate(async (uid) => {
        // @ts-ignore — absolute Vite dev-server path (runtime-only)
        const { useStoryStore } = await import('/src/store/story.ts')
        const list = useStoryStore.getState().stories[uid] || []
        return list.length > 0 ? list[list.length - 1].id : null
      }, idA)
      if (!storyId) throw new Error('new story did not enter the author store')

      await expect
        .poll(
          () =>
            pageB.evaluate(async (id) => {
              // @ts-ignore — absolute Vite dev-server path (runtime-only)
              const { getStoryKey } = await import('/src/lib/shadowVaultDb.ts')
              return !!(await getStoryKey(id))
            }, storyId),
          { timeout: 90000, message: 'B never received STORY_KEY' }
        )
        .toBe(true)

      await expect
        .poll(
          () =>
            pageB.evaluate(async (uid) => {
              // @ts-ignore — absolute Vite dev-server path (runtime-only)
              const { useStoryStore } = await import('/src/store/story.ts')
              const list = useStoryStore.getState().stories[uid] || []
              return list[0]?.decryptedData?.text ?? null
            }, idA),
          { timeout: 90000, message: 'story B was not delivered live (without reload)' }
        )
        .toBe(storyText)

      await pageB.reload()
      await expect
        .poll(
          () =>
            pageB.evaluate(async (uid) => {
              // @ts-ignore — absolute Vite dev-server path (runtime-only)
              const { useStoryStore } = await import('/src/store/story.ts')
              const list = useStoryStore.getState().stories[uid] || []
              return list[0]?.decryptedData?.text ?? null
            }, idA),
          { timeout: 90000, message: 'story B was not decrypted after reload' }
        )
        .toBe(storyText)

      await pageB
        .locator('aside span')
        .filter({ hasText: /^Story$/ })
        .first()
        .click()
      await expect(pageB.getByText(storyText).first()).toBeVisible({ timeout: 30000 })

      const apiC = await apiFor(pageC, 'e2e-story-c')
      const rawForC = await apiC.get(`/api/stories/user/${idA}`)
      expect(rawForC.status(), 'outsider story listing endpoint must not exist').toBe(404)
      const byIdForC = await apiC.get(`/api/stories/${storyId}`)
      expect(byIdForC.status(), 'outsider story-by-id endpoint must not exist').toBe(404)

      const cVisible = await pageC.evaluate(async (uid) => {
        // @ts-ignore — absolute Vite dev-server path (runtime-only)
        const { useStoryStore } = await import('/src/store/story.ts')
        await useStoryStore.getState().hydrateStories()
        return (useStoryStore.getState().stories[uid] || []).length
      }, idA)
      expect(cVisible, 'C never received the story key, so it has no local story').toBe(0)

      const apiA = await apiFor(pageA, 'e2e-story-a')
      const blocked = await apiA.post(`/api/users/${idC}/block`, {})
      expect(blocked.status(), 'block C must return 200').toBe(200)
      expect((await apiC.get(`/api/stories/user/${idA}`)).status()).toBe(404)

      expireStory(storyId)
      await pageA.evaluate(async (uid: string) => {
        // @ts-ignore — absolute Vite dev-server path (runtime-only)
        const { useStoryStore } = await import('/src/store/story.ts')
        type LocalStory = { expiresAt: string; [key: string]: unknown }
        const state = useStoryStore.getState() as unknown as {
          stories: Record<string, LocalStory[]>
        }
        const expired = (state.stories[uid] || []).map((story: LocalStory) => ({
          ...story,
          expiresAt: new Date(Date.now() - 1000).toISOString()
        }))
        useStoryStore.setState((previous: { stories: Record<string, LocalStory[]> }) => ({
          stories: { ...previous.stories, [uid]: expired }
        }))
        await useStoryStore.getState().pruneExpiredStories()
      }, idA)
      await expect
        .poll(
          () =>
            pageA.evaluate(
              async ({ uid, id }: { uid: string; id: string }) => {
                // @ts-ignore — absolute Vite dev-server path (runtime-only)
                const { useStoryStore } = await import('/src/store/story.ts')
                // @ts-ignore — absolute Vite dev-server path (runtime-only)
                const { getStoryKey } = await import('/src/lib/shadowVaultDb.ts')
                // @ts-ignore — absolute Vite dev-server path (runtime-only)
                const { getStoryRecord } = await import('/src/lib/storyStorage.ts')
                const list = useStoryStore.getState().stories[uid] || []
                return {
                  count: list.length,
                  hasKey: !!(await getStoryKey(id)),
                  hasRecord: !!(await getStoryRecord(id))
                }
              },
              { uid: idA, id: storyId }
            ),
          { timeout: 30000, message: 'expired story and key were not pruned locally' }
        )
        .toEqual({ count: 0, hasKey: false, hasRecord: false })
    } finally {
      await ctxA.close()
      await ctxB.close()
      await ctxC.close()
    }
  })
})
