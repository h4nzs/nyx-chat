// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OHTTP_PREVIEW_ALLOWLIST } from '@nyx/shared'

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  ohttpFetch: vi.fn(),
  sanitizeImage: vi.fn(),
  encryptFileViaWorker: vi.fn(),
  uploadEncryptedObject: vi.fn()
}))

vi.mock('@lib/api', () => ({ api: mocks.api }))
vi.mock('@lib/clientVersion', () => ({
  clientVersionHeaders: () => ({ 'x-nyx-client-version': '3.0.0' })
}))
vi.mock('@utils/crypto', () => ({
  encryptFileViaWorker: mocks.encryptFileViaWorker,
  decryptFile: vi.fn()
}))
vi.mock('@utils/url', () => ({ toAbsoluteUrl: (value: string) => value }))
vi.mock('../imageSanitizer', () => ({ sanitizeImage: mocks.sanitizeImage }))
vi.mock('../r2', () => ({ uploadEncryptedObject: mocks.uploadEncryptedObject }))
vi.mock('../encryptedDownload', () => ({
  fetchEncryptedBlob: vi.fn(),
  maxCiphertextBytesForFileSize: () => 4096
}))
vi.mock('../fileMetadata', () => ({ resolveFileMimeType: () => 'image/jpeg' }))
vi.mock('../opfsStorage', () => ({ releaseOpfsTempBlob: vi.fn(async () => undefined) }))
vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => ({ accessToken: 'token-1' }) }
}))
vi.mock('../ohttpClient', () => ({
  ohttpEnabled: () => true,
  ohttpFetch: mocks.ohttpFetch
}))

import { fetchLinkPreviewForComposer } from '../linkPreviewClient'

const URL = 'https://signal.org/blog'
const KEY = 'A'.repeat(43)
const encoder = new TextEncoder()

function jsonResponse(value: unknown, status = 200) {
  return {
    status,
    headers: [['content-type', 'application/json']] as [string, string][],
    body: encoder.encode(JSON.stringify(value))
  }
}

function metadata() {
  return {
    url: URL,
    title: 'Signal Blog',
    description: 'Privacy engineering',
    siteName: 'Signal',
    image: 'https://cdn.signal.org/cover.png'
  }
}

describe('fetchLinkPreviewForComposer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.mockResolvedValue({ token: 'preview-token', expiresInSeconds: 120 })
  })

  it('uses an account-free token and preview OHTTP relay for metadata and image', async () => {
    mocks.ohttpFetch.mockResolvedValueOnce(jsonResponse(metadata())).mockResolvedValueOnce({
      status: 200,
      headers: [['content-type', 'image/png']] as [string, string][],
      body: new Uint8Array(10)
    })
    const clean = new File([new Uint8Array(8)], 'preview.png', { type: 'image/png' })
    mocks.sanitizeImage.mockResolvedValue(clean)
    mocks.encryptFileViaWorker.mockResolvedValue({ key: KEY, encryptedBlob: new Blob(['enc']) })
    mocks.uploadEncryptedObject.mockResolvedValue({
      url: 'https://cdn.nyx/attachments/file-1',
      key: KEY
    })

    const preview = await fetchLinkPreviewForComposer(URL)

    expect(mocks.api).toHaveBeenCalledWith('/api/previews/token', {
      method: 'POST',
      signal: undefined,
      timeoutMs: 10_000
    })
    expect(mocks.ohttpFetch).toHaveBeenCalledTimes(2)
    expect(mocks.ohttpFetch).toHaveBeenNthCalledWith(
      1,
      '/api/previews',
      expect.objectContaining({
        method: 'POST',
        withToken: false,
        relayUrl: '/api/ohttp/preview/relay',
        headers: [
          ['content-type', 'application/json'],
          ['authorization', 'Bearer preview-token']
        ],
        allowlist: OHTTP_PREVIEW_ALLOWLIST,
        config: expect.objectContaining({
          url: '/api/ohttp/preview/config',
          cacheKey: 'preview-egress'
        })
      })
    )
    const firstBody = mocks.ohttpFetch.mock.calls[0]![1].body as Uint8Array
    expect(JSON.parse(new TextDecoder().decode(firstBody))).toEqual({ url: URL })
    const secondCall = mocks.ohttpFetch.mock.calls[1]!
    expect(secondCall[0]).toBe('/api/previews/image')
    const secondBody = secondCall[1].body as Uint8Array
    expect(JSON.parse(new TextDecoder().decode(secondBody))).toEqual({
      url: 'https://cdn.signal.org/cover.png'
    })
    expect(mocks.uploadEncryptedObject).toHaveBeenCalledWith(
      expect.objectContaining({ folder: 'attachments', signal: undefined })
    )
    expect(preview).toEqual({
      url: URL,
      title: 'Signal Blog',
      description: 'Privacy engineering',
      siteName: 'Signal',
      image: {
        url: 'https://cdn.nyx/attachments/file-1',
        key: KEY,
        type: 'image/png',
        size: clean.size
      }
    })
    expect(JSON.stringify(preview)).not.toContain('cdn.signal.org')
  })

  it('keeps the text preview when the image OHTTP request fails', async () => {
    mocks.ohttpFetch
      .mockResolvedValueOnce(jsonResponse(metadata()))
      .mockResolvedValueOnce(jsonResponse({ error: 'Could not fetch preview image' }, 400))

    await expect(fetchLinkPreviewForComposer(URL)).resolves.toEqual({
      url: URL,
      title: 'Signal Blog',
      description: 'Privacy engineering',
      siteName: 'Signal'
    })
    expect(mocks.ohttpFetch).toHaveBeenCalledTimes(2)
    expect(mocks.uploadEncryptedObject).not.toHaveBeenCalled()
  })

  it('rejects a metadata response for a different URL without fetching its image', async () => {
    mocks.ohttpFetch.mockResolvedValueOnce(
      jsonResponse({ ...metadata(), url: 'https://signal.org/other' })
    )

    await expect(fetchLinkPreviewForComposer(URL)).resolves.toBeNull()
    expect(mocks.ohttpFetch).toHaveBeenCalledTimes(1)
  })

  it('fails when the preview token route is unavailable', async () => {
    mocks.api.mockRejectedValue(new Error('PREVIEW_EGRESS_UNAVAILABLE'))

    await expect(fetchLinkPreviewForComposer(URL)).rejects.toThrow('PREVIEW_EGRESS_UNAVAILABLE')
    expect(mocks.ohttpFetch).not.toHaveBeenCalled()
  })
})
