// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  OHTTP_AEAD_AES256_GCM,
  OHTTP_KDF_SHA256,
  OHTTP_KEM_P256_SHA256,
  OHTTP_KEM_XWING,
  OHTTP_XWING_ACCEPT,
  encodeOhttpKeyConfigCollection
} from '@nyx/shared'
import { OHTTP_CONFIG_PIN_KEY, OHTTP_HYBRID_PIN_KEY, OhttpPinError } from '../ohttpPin'
import {
  _resetOhttpClientForTests,
  loadOhttpConfig,
  ohttpFetch,
  ohttpServerAvailable
} from '../ohttpClient'

function collectionBytes(keyId = 1, fill = 1, kemId = OHTTP_KEM_P256_SHA256): Uint8Array {
  return encodeOhttpKeyConfigCollection([
    {
      keyId,
      kemId,
      kdfId: OHTTP_KDF_SHA256,
      aeadId: OHTTP_AEAD_AES256_GCM,
      publicKey: new Uint8Array(kemId === OHTTP_KEM_XWING ? 1216 : 65).fill(fill)
    }
  ])
}

function mockConfigResponse(bytes: Uint8Array) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  })) as unknown as typeof fetch
}

describe('ohttpClient', () => {
  beforeEach(() => {
    _resetOhttpClientForTests()
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    _resetOhttpClientForTests()
  })

  it('selects the highest key id and pins its public key', async () => {
    const bytes = collectionBytes(1, 3)
    const fetchMock = mockConfigResponse(bytes)
    vi.stubGlobal('fetch', fetchMock)

    const config = await loadOhttpConfig()

    expect(config.keyId).toBe(1)
    expect(config.configB64).toBeTruthy()
    const pin = JSON.parse(localStorage.getItem(OHTTP_CONFIG_PIN_KEY) ?? '{}')
    expect(pin['1']).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a config whose key changed and does not adopt it (fail-closed)', async () => {
    const fetchMock = mockConfigResponse(collectionBytes(1, 9))
    vi.stubGlobal('fetch', fetchMock)
    localStorage.setItem(OHTTP_CONFIG_PIN_KEY, JSON.stringify({ '1': 'pin-old' }))

    await expect(loadOhttpConfig()).rejects.toThrow(OhttpPinError)
    await expect(loadOhttpConfig()).rejects.toThrow('OHTTP_CONFIG_CHANGED')
    expect(JSON.parse(localStorage.getItem(OHTTP_CONFIG_PIN_KEY) ?? '{}')).toEqual({
      '1': 'pin-old'
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('accepts a config matching the stored pin', async () => {
    const bytes = collectionBytes(1, 7)
    vi.stubGlobal('fetch', mockConfigResponse(bytes))
    await loadOhttpConfig()
    const pinned = localStorage.getItem(OHTTP_CONFIG_PIN_KEY)

    _resetOhttpClientForTests()
    vi.stubGlobal('fetch', mockConfigResponse(bytes))

    const config = await loadOhttpConfig()
    expect(config.keyId).toBe(1)
    expect(localStorage.getItem(OHTTP_CONFIG_PIN_KEY)).toBe(pinned)
  })

  it('requests the hybrid suite and pins X-Wing separately', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      expect(headers.accept).toBe(OHTTP_XWING_ACCEPT)
      const bytes = collectionBytes(3, 4, OHTTP_KEM_XWING)
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    const config = await loadOhttpConfig()

    expect(config.keyId).toBe(3)
    expect(JSON.parse(localStorage.getItem(OHTTP_HYBRID_PIN_KEY) ?? '{}')).toEqual({
      '3': expect.any(String)
    })
    expect(localStorage.getItem(OHTTP_CONFIG_PIN_KEY)).toBeNull()
  })

  it('rejects a downgrade to P-256 once a hybrid key was pinned', async () => {
    vi.stubGlobal('fetch', mockConfigResponse(collectionBytes(1, 5)))
    localStorage.setItem(OHTTP_HYBRID_PIN_KEY, JSON.stringify({ '3': 'pin-hybrid-old' }))

    await expect(loadOhttpConfig()).rejects.toThrow('OHTTP_HYBRID_REMOVED')
    expect(localStorage.getItem(OHTTP_HYBRID_PIN_KEY)).toBe(
      JSON.stringify({ '3': 'pin-hybrid-old' })
    )
  })

  it('rejects targets outside the allowlist before the worker/fetch is created', async () => {
    vi.stubEnv('VITE_OHTTP_ENABLED', '1')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(ohttpFetch('/api/admin/cleanup')).rejects.toThrow('OHTTP_TARGET_NOT_ALLOWED')
    await expect(ohttpFetch('https://evil.example/api/users/search')).rejects.toThrow(
      'OHTTP_CROSS_ORIGIN'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects all requests when the feature is explicitly off', async () => {
    vi.stubEnv('VITE_OHTTP_ENABLED', '0')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(ohttpFetch('/api/users/search?q=a')).rejects.toThrow('OHTTP_DISABLED')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('treats a missing server config as a failure, never as a direct-path fallback', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 404 })) as unknown as typeof fetch
    vi.stubGlobal('fetch', fetchMock)

    await expect(ohttpServerAvailable()).rejects.toThrow(/HTTP 404/)
    await expect(ohttpServerAvailable()).rejects.toThrow(/HTTP 404/)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('answers false without probing only when the build turns OHTTP off', async () => {
    vi.stubEnv('VITE_OHTTP_ENABLED', '0')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    expect(await ohttpServerAvailable()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps a broken OHTTP config fail-closed', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch
    vi.stubGlobal('fetch', fetchMock)

    await expect(ohttpServerAvailable()).rejects.toThrow(/HTTP 500/)
    await expect(ohttpServerAvailable()).rejects.toThrow(/HTTP 500/)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('sends no cookies to the relay in token mode and includes them only when token mode is off', async () => {
    const posted: Record<string, unknown>[] = []
    class FakeWorker {
      onmessage: ((event: { data: Record<string, unknown> }) => void) | null = null
      constructor(_url: unknown, _options?: unknown) {}
      terminate(): void {}
      postMessage(message: Record<string, unknown>): void {
        posted.push(message)
        this.onmessage?.({
          data: { id: message.id, ok: true, status: 200, headers: [], bodyB64: '' }
        })
      }
    }
    vi.stubGlobal('Worker', FakeWorker)
    const bytes = collectionBytes(1, 3)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        if (String(input).includes('/api/csrf-token')) {
          return { ok: true, status: 200, json: async () => ({ csrfToken: 'csrf-test' }) }
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        }
      })
    )
    vi.stubEnv('VITE_OHTTP_ENABLED', '1')

    vi.stubEnv('VITE_OHTTP_TOKEN_MODE', 'on')
    await ohttpFetch('/api/users/search?q=abc', {
      headers: [['authorization', 'Bearer inner-token']]
    })
    expect(posted[0]?.credentials).toBe('omit')

    vi.stubEnv('VITE_OHTTP_TOKEN_MODE', 'off')
    await ohttpFetch('/api/users/search?q=abc')
    expect(posted[1]?.credentials).toBe('include')
  })
})
