// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const connectSocket = vi.fn()

const authState: { accessToken: string | null; user: { id: string } | null } = {
  accessToken: 'tok',
  user: { id: 'u1' },
}

vi.mock('@lib/transportClient', () => ({ connectSocket }))
vi.mock('@lib/api', () => ({ authFetch: vi.fn() }))
vi.mock('@store/auth', () => ({
  useAuthStore: { getState: () => authState },
}))

import { useConnectionStore, clearReconnectTimer } from '../connection'

const setVisibility = (state: string) =>
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })

beforeEach(() => {
  vi.useFakeTimers()
  connectSocket.mockReset()
  authState.accessToken = 'tok'
  authState.user = { id: 'u1' }
  setVisibility('visible')
  clearReconnectTimer()
  useConnectionStore.setState({ status: 'connected' })
  vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('connection scheduleReconnect + visibilitychange (FIX 1)', () => {
  it('re-arms reconnect when the tab becomes visible after a hidden disconnect', async () => {
    setVisibility('hidden')
    useConnectionStore.getState().setStatus('disconnected')
    expect(connectSocket).not.toHaveBeenCalled()

    setVisibility('visible')
    document.dispatchEvent(new Event('visibilitychange'))

    await vi.advanceTimersByTimeAsync(2000)
    expect(connectSocket).toHaveBeenCalledTimes(1)
  })

  it('does not double-schedule when a reconnect timer is already pending', async () => {
    setVisibility('visible')
    useConnectionStore.getState().setStatus('disconnected')

    document.dispatchEvent(new Event('visibilitychange'))

    await vi.advanceTimersByTimeAsync(2000)
    expect(connectSocket).toHaveBeenCalledTimes(1)
  })

  it('ignores visibilitychange when status is connected', () => {
    setVisibility('visible')
    useConnectionStore.setState({ status: 'connected' })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(connectSocket).not.toHaveBeenCalled()
  })

  it('does not reconnect when there is no active session (accessToken missing)', async () => {
    authState.accessToken = null
    authState.user = null

    setVisibility('hidden')
    useConnectionStore.getState().setStatus('disconnected')
    setVisibility('visible')
    document.dispatchEvent(new Event('visibilitychange'))

    await vi.advanceTimersByTimeAsync(2000)
    expect(connectSocket).not.toHaveBeenCalled()
  })
})
