// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const silentRefreshMock = vi.fn()
let failureKind: 'auth' | 'transient' | null = null

vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ user: { id: 'u1' }, silentRefresh: silentRefreshMock }),
  },
  getLastRefreshFailureKind: () => failureKind,
}))
vi.mock('@utils/fingerprint', () => ({
  getPersistentInstallationId: vi.fn(async () => 'iid-test'),
}))
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }))

import { authFetch, setAuthFailureHandler, ApiError } from '../api'

const fetchMock = vi.fn()

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response
}

beforeEach(() => {
  failureKind = null
  silentRefreshMock.mockReset()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('authFetch: a transient refresh failure must not log out', () => {
  it('transient → the logout handler is NOT called, the original error is thrown', async () => {
    const onAuthFailure = vi.fn(async () => {})
    setAuthFailureHandler(onAuthFailure)

    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: 'Unauthorized' }))
    silentRefreshMock.mockImplementation(async () => {
      failureKind = 'transient'
      return false
    })

    await expect(authFetch('/api/secret')).rejects.toBeInstanceOf(ApiError)
    expect(silentRefreshMock).toHaveBeenCalledTimes(1)
    expect(onAuthFailure).not.toHaveBeenCalled()
  })

  it('auth (401/403) → logout handler is called once', async () => {
    const onAuthFailure = vi.fn(async () => {})
    setAuthFailureHandler(onAuthFailure)

    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: 'Unauthorized' }))
    silentRefreshMock.mockImplementation(async () => {
      failureKind = 'auth'
      return false
    })

    await expect(authFetch('/api/secret')).rejects.toBeInstanceOf(ApiError)
    expect(onAuthFailure).toHaveBeenCalledTimes(1)
  })

  it('refresh succeeds → the original request is retried and its result returned', async () => {
    const onAuthFailure = vi.fn(async () => {})
    setAuthFailureHandler(onAuthFailure)

    fetchMock
      .mockResolvedValueOnce(jsonResponse(401, { error: 'Unauthorized' }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    silentRefreshMock.mockResolvedValue(true)

    await expect(authFetch<{ ok: boolean }>('/api/secret')).resolves.toEqual({ ok: true })
    expect(onAuthFailure).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
