// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { api, ApiError } from '../api'

vi.mock('@utils/fingerprint', () => ({
  getPersistentInstallationId: vi.fn(async () => 'iid-test'),
}))
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }))

const fetchMock = vi.fn()

function hangingFetch() {
  return (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
}

function okResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as unknown as Response
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('api() timeout (ROBUSTNESS)', () => {
  it('throws ApiError(0) with a timeout message when fetch hangs', async () => {
    fetchMock.mockImplementation(hangingFetch())

    await expect(api('/api/slow', { timeoutMs: 20 })).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining('Request timeout'),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('timeout rejection is still instanceof ApiError (consistent with the network error path)', async () => {
    fetchMock.mockImplementation(hangingFetch())

    const err: unknown = await api('/api/slow', { timeoutMs: 20 }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(0)
  })

  it('succeeds when fetch responds before the timeout', async () => {
    fetchMock.mockResolvedValue(okResponse({ ok: true }))

    const data = await api<{ ok: boolean }>('/api/fast', { timeoutMs: 1000 })
    expect(data).toEqual({ ok: true })
  })

  it('external abort passed through unchanged (not turned into an ApiError timeout)', async () => {
    fetchMock.mockImplementation(hangingFetch())

    const controller = new AbortController()
    const p = api('/api/external-abort', { signal: controller.signal, timeoutMs: 5000 })
    controller.abort(new DOMException('aborted by the caller', 'AbortError'))

    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('timeoutMs 0 disables the timer (a long request still completes without ApiError)', async () => {
    let release: ((v: Response) => void) | null = null
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        })
    )

    const p = api('/api/no-timeout', { timeoutMs: 0 })
    await new Promise((r) => setTimeout(r, 30))
    release!(okResponse({ late: true }))

    await expect(p).resolves.toEqual({ late: true })
  })
})
