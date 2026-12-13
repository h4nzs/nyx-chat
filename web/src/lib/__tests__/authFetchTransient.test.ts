// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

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

describe('authFetch: kegagalan refresh transien tidak boleh logout', () => {
  it('transient → handler logout TIDAK dipanggil, error asli dilempar', async () => {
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

  it('auth (401/403) → handler logout dipanggil sekali', async () => {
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

  it('refresh sukses → request asli diulang dan hasilnya dikembalikan', async () => {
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
