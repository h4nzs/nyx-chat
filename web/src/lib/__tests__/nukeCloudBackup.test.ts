// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'
import 'fake-indexeddb/auto'

const calls: string[] = []

const deleteCloudBackup = vi.fn(async (_arg?: unknown) => {
  calls.push('deleteCloudBackup')
})
vi.mock('@lib/backupTransport', () => ({
  deleteCloudBackup: (arg?: unknown) => deleteCloudBackup(arg)
}))

import { executeLocalWipe } from '../nukeProtocol'

beforeEach(() => {
  vi.clearAllMocks()
  calls.length = 0
  deleteCloudBackup.mockImplementation(async (_arg?: unknown) => {
    calls.push('deleteCloudBackup')
  })

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('logout-all')) calls.push('logout-all')
    else if (url.includes('csrf-token')) calls.push('csrf-token')
    return {
      ok: true,
      json: async () => ({ csrfToken: 'csrf' })
    } as unknown as Response
  })

  vi.spyOn(window, 'location', 'get').mockReturnValue({
    href: 'http://localhost/',
    search: '',
    hash: '',
    replace: vi.fn(),
    reload: vi.fn()
  } as unknown as Location)
})

describe('executeLocalWipe → delete cloud backup', () => {
  it('calls deleteCloudBackup BEFORE logout-all', async () => {
    await executeLocalWipe('/login')

    expect(deleteCloudBackup).toHaveBeenCalledTimes(1)
    const deleteIndex = calls.indexOf('deleteCloudBackup')
    const logoutIndex = calls.indexOf('logout-all')
    expect(deleteIndex).toBeGreaterThanOrEqual(0)
    expect(logoutIndex).toBeGreaterThanOrEqual(0)
    expect(deleteIndex).toBeLessThan(logoutIndex)
  })

  it('cloud backup deletion failure does not stop the local wipe', async () => {
    deleteCloudBackup.mockRejectedValue(new Error('No cloud backup found'))

    await executeLocalWipe('/login')

    expect(calls).toContain('logout-all')
    expect(window.location.replace).toHaveBeenCalledWith('/login')
  })
})
