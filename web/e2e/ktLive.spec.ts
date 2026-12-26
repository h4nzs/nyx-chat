// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, Page } from '@playwright/test'
import { registerUser } from './helpers/registration'
import { CLIENT_VERSION_HEADERS } from './helpers/api'

async function csrfFor(page: Page, installationId: string): Promise<string> {
  const response = await page.request.get('/api/csrf-token', {
    headers: { ...CLIENT_VERSION_HEADERS, 'x-nyx-installation-id': installationId }
  })
  expect(response.status(), 'GET /api/csrf-token must return 200').toBe(200)
  return ((await response.json()) as { csrfToken: string }).csrfToken
}

test.describe('KT live (ABI 2)', () => {
  test.setTimeout(300000)

  test('config ABI 2, head, anchor, and public proofs can be fetched', async ({ page }) => {
    await registerUser(page, 'KT Live User', `ktlive_${Date.now()}`)

    const configResponse = await page.request.get('/api/keys/kt/config')
    const config = (await configResponse.json()) as {
      error?: string
      abiVersion?: number
      signatureKey?: string
      mode?: number
      searchKeyPrefix?: string
    }

    if (configResponse.status() === 503 && config.error === 'KT_QUERY_DISABLED') {
      test.skip(true, 'KT_QUERY_URL is not enabled in the test stack')
    }
    expect(configResponse.status(), 'GET /api/keys/kt/config must return 200').toBe(200)
    expect(config.abiVersion, 'the client only trusts ABI 2').toBe(2)
    expect(config.signatureKey, 'ML-DSA-65 signing key = 1952 bytes hex').toMatch(
      /^[0-9a-f]{3904}$/
    )
    expect(typeof config.mode).toBe('number')

    const headResponse = await page.request.get('/api/keys/kt/head')
    expect(headResponse.status(), 'GET /api/keys/kt/head must return 200').toBe(200)
    const head = (await headResponse.json()) as {
      treeSize?: number
      timestamp?: number
      root?: string
    }
    expect(head.treeSize, 'treeSize must be a positive number').toBeGreaterThan(0)
    expect(Number.isInteger(head.treeSize)).toBe(true)
    expect(head.root, 'root is 32-byte hex').toMatch(/^[0-9a-f]{64}$/)
    expect(typeof head.timestamp).toBe('number')

    const anchorResponse = await page.request.get('/api/keys/kt/distinguished')
    expect(anchorResponse.status(), 'GET /api/keys/kt/distinguished must return 200').toBe(200)
    const anchor = (await anchorResponse.json()) as { fullTreeHead?: string; condensed?: string }
    expect(anchor.fullTreeHead, 'fullTreeHead base64url').toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(anchor.condensed, 'condensed base64url').toMatch(/^[A-Za-z0-9_-]{40,}$/)

    const installationId = 'e2e-kt-live'
    const searchResponse = await page.request.post('/api/keys/kt/search', {
      headers: {
        ...CLIENT_VERSION_HEADERS,
        'x-nyx-installation-id': installationId,
        'csrf-token': await csrfFor(page, installationId)
      },
      data: { key: Buffer.from('distinguished').toString('base64url') }
    })
    expect([200, 404], `POST /api/keys/kt/search answered ${searchResponse.status()}`).toContain(
      searchResponse.status()
    )
    if (searchResponse.status() === 200) {
      const proof = (await searchResponse.json()) as { fullTreeHead?: string; condensed?: string }
      expect(proof.fullTreeHead).toMatch(/^[A-Za-z0-9_-]{40,}$/)
      expect(proof.condensed).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    }
  })
})
