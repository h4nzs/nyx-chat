// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { expect, type APIResponse, type Page } from '@playwright/test'
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'

const webPackage = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
) as { version: string }

export const CLIENT_VERSION_HEADERS: Record<string, string> = {
  'x-nyx-client-version': webPackage.version
}

export type Api = {
  get: (path: string) => Promise<APIResponse>
  post: (path: string, data: unknown) => Promise<APIResponse>
  delete: (path: string, data?: unknown) => Promise<APIResponse>
}

export async function csrfFor(page: Page, installationId: string): Promise<string> {
  const response = await page.request.get('/api/csrf-token', {
    headers: { ...CLIENT_VERSION_HEADERS, 'x-nyx-installation-id': installationId }
  })
  expect(response.status(), 'GET /api/csrf-token must return 200').toBe(200)
  return ((await response.json()) as { csrfToken: string }).csrfToken
}

export async function conversationRequest(
  page: Page,
  input: {
    token: string
    epoch: number
    method: 'GET' | 'POST'
    path: string
    body?: string
  }
): Promise<APIResponse> {
  const timestamp = Math.floor(Date.now() / 1000)
  const body = input.body ?? ''
  const digest = createHash('sha256').update(body).digest('hex')
  const proof = createHmac('sha256', input.token)
    .update([input.method, input.path, digest, String(timestamp)].join('\n'))
    .digest('base64url')
  return page.request.fetch(input.path, {
    method: input.method,
    headers: {
      ...CLIENT_VERSION_HEADERS,
      'content-type': 'application/json',
      'x-nyx-conversation-token': input.token,
      'x-nyx-token-epoch': String(input.epoch),
      'x-nyx-token-time': String(timestamp),
      'x-nyx-token-proof': proof
    },
    data: body || undefined
  })
}

export async function apiFor(page: Page, installationId: string): Promise<Api> {
  let csrfToken = ''

  async function refreshCsrf() {
    csrfToken = await csrfFor(page, installationId)
  }

  await refreshCsrf()

  const headers = (extra: Record<string, string> = {}) => ({
    ...CLIENT_VERSION_HEADERS,
    'x-nyx-installation-id': installationId,
    'csrf-token': csrfToken,
    ...extra
  })

  return {
    get: (path) => page.request.get(path, { headers: headers() }),
    post: async (path, data) => {
      const response = await page.request.post(path, { headers: headers(), data })
      if (response.status() === 403) {
        await refreshCsrf()
        return page.request.post(path, { headers: headers(), data })
      }
      return response
    },
    delete: async (path, data) => {
      const response = await page.request.delete(path, { headers: headers(), data })
      if (response.status() === 403) {
        await refreshCsrf()
        return page.request.delete(path, { headers: headers(), data })
      }
      return response
    }
  }
}
